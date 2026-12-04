/* Lightweaver v3 — safe automatic installer + technician diagnostics. */
import React, { useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore } from 'react';
import { I } from './lw-shared.jsx';
import { connectESP, disconnectESP, espCanReportFirmwareIdentity, flashFirmware, inspectConnectedESP, readConnectedEspFirmwareIdentity, writeApplicationWithoutReset } from '../lib/flash.js';
import { selectEspSerialPort } from '../lib/serialPortSelection.js';
import { helloUsbCard } from '../lib/usbCardHello.js';
import { CHANGE_WIFI_OVER_USB_LABEL, canChangeWifiOverUsb, connectHelloCardOverWifi, describeUsbHello, usbHelloNextStep, usbWifiSetupMessage } from '../lib/usbCardHelloFollowUp.js';
import {
  FLASH_COMPLETE_RELEASED_LOG,
  FLASH_COMPLETE_RELEASED_STATUS,
  flashFirmwareAndRelease,
  resetEspIntoApp,
} from '../lib/flashWorkflow.js';
import {
  DEFAULT_LIGHTWEAVER_FACTORY_FLASH_ADDRESS,
  DEFAULT_WLED_APP_FLASH_ADDRESS,
  validateFirmwareImage,
  validateFlashPlan,
  validateInstallHardware,
  validateProductionInstallRelease,
  replaceInstallConnection,
} from '../lib/flashPlan.js';
import { formatFirmwareBuildLabel, loadProductionFirmwareRelease } from '../lib/firmwareRelease.js';
import { SECURE_INSTALLER_URL, detectPlatformCapabilities } from '../lib/platformCapabilities.js';
import { nextCardConnectionAction } from '../lib/cardConnectionFlow.js';
import { createBridgeResultChannel, launchBridgeOperation, resumeBridgeReturnCode } from '../lib/bridgeLaunch.js';
import { saveCurrentProjectToLibraryGuarded } from '../lib/projectStorage.js';
import { useProject } from '../state/ProjectContext.jsx';
import { CardCommissioningPanel, CardCommissioningSteps } from '../components/card/CardCommissioningPanel.jsx';
import { ProgressRail } from '../components/ui/ProgressRail.jsx';
import { readCardProjectEvidence, readCardStatusEnvelope } from '../lib/cardPushClient.js';
import { readCardWiringCandidateEvidence } from '../lib/cardWiringSafety.js';
import {
  beginCardCommissioning,
  CARD_COMMISSIONING_CHANGED_EVENT,
  commissioningReconnectHost,
  completeCardInstall,
  readCardCommissioning,
  recordCardUsbWifiAttempt,
  selectCardCommissioningStage,
  writeCardCommissioning,
} from '../lib/cardCommissioningFlow.js';
import { takeUsbWifiChange } from '../lib/usbWifiChangeEntry.js';
import { openUsbWifiSession, usbWifiErrorMessage } from '../lib/usbWifiProvisioning.js';
import {
  cardSupportsSoftwareFirmwareUpdateGrant,
  describeFirmwareUpdate,
  factoryCardReadyForNetworkFirmwareUpdate,
  normalizeFirmwareUpdateCard,
  resolveInstalledFirmware,
} from '../lib/firmwareUpdatePlan.js';
import { getCardBridgeState, openLocalCardPage } from '../lib/cardBridge.js';
import { persistCardIdentity, readPersistedCardIdentity, setupNetworkLabelForCardId } from '../lib/cardIdentity.js';
import { pairDiscoveredCard } from '../lib/cardPairing.js';
import { classifyCardReadiness } from '../lib/cardReadiness.js';
import { CARD_LINK_CONNECT_TIMEOUT_MS, isCardLinkConnected, reportCardStatusEnvelope } from '../lib/cardLink.js';
import {
  canPushDirectlyToCard,
  candidateCardHosts,
  cardConnectionOptionsFor,
  CARD_HOST_STORAGE_KEY,
  isLocalCardHost,
  normalizeCardHost,
  readStoredCardHost,
  readStoredCardHostHistory,
} from '../lib/cardConnection.js';
import {
  beginInstallFirmwareVerification,
  clearInstallFirmwareEvidence,
  reportInstallFirmwareEvidence,
} from '../lib/installFirmwareEvidence.js';
import { openInChrome } from '../lib/openInChrome.js';
import { loadVerifiedFirmwareUpdateRelease } from '../lib/firmwareUpdateRelease.js';
import {
  beginUsbFirmwareUpdateSession,
  clearFirmwareUpdateSessionIfMatches,
  correlateFirmwareUpdateRecovery,
  createCardFirmwareUpdater,
  hasPendingUsbFirmwareRecovery,
  readFirmwareUpdateSession,
  readFirmwareUpdateStatus,
  saveFirmwareUpdateSession,
  subscribeToUsbFirmwareRecovery,
  withUsbFirmwareRecoveryLock,
} from '../lib/cardFirmwareUpdater.js';
import { pairedUsbRecoveryBridgeLifecycle, recoverFirmwareUpdate } from '../lib/firmwareUpdateRecovery.js';
import { cardReturnDestination, clearCardReturnIntent } from '../lib/cardReturnIntent.js';
import { runPreservingUsbBootstrap } from '../lib/preservingUsbBootstrap.js';
import { connectCardTransport, getActiveCardTransportAuthority } from '../lib/cardTransport.js';
import { consumeCardUpdateAutostart } from '../lib/cardUpdatePrompt.js';
import { probeFirmwareUpdateGrantService, requestSoftwareFirmwareUpdateGrant } from '../lib/ownerFirmwareUpdateGrant.js';
import {
  cardRestartedAfterUsbInspection,
  clearActiveUsbInspection,
  recordUsbHardwareEvidence,
  registerActiveUsbInspection,
  releaseActiveUsbInspection,
  requireFreshRuntimeAfterUsbInspection,
} from '../lib/usbInspection.js';
import { dismissNoticeKey, publishNotice } from '../lib/noticeLayer.js';

  const LIGHTWEAVER_FIRMWARE_NAME = 'lightweaver-controller-esp32s3-factory.bin';

  // Mockup-bug guard: keep button-internal glyphs at the mockup's 16px so the
  // larger 24-viewBox icons do not blow up inside .btn-lg / .fw-file / .fl-warn.
  const ICON16 = { width: 16, height: 16, flexShrink: 0 };

  function fmtSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }

  // Inspection runs in the ESP ROM loader. Closing Web Serial without a reset
  // leaves the card application and Wi-Fi stopped, so every non-flash exit
  // restarts the app before releasing the browser's port handle.
  async function releaseInspectedConnection(loader, transport) {
    if (!loader && !transport) return true;
    try { await resetEspIntoApp(transport, loader); } catch { /* reset may tear down USB after succeeding */ }
    return disconnectESP(loader, transport);
  }

  function TechnicianFlashScreen({ embedded = false } = {}) {
    const hasWebSerial = typeof navigator !== 'undefined' && 'serial' in navigator;

    const [connected, setConnected] = useState(false);
    const [connecting, setConnecting] = useState(false);
    const [fw, setFw] = useState(null);
    const [erase, setErase] = useState(true);
    const [eraseConfirmed, setEraseConfirmed] = useState(false);
    const [addr, setAddr] = useState(DEFAULT_LIGHTWEAVER_FACTORY_FLASH_ADDRESS);
    const [flashing, setFlashing] = useState(false);
    const [progress, setProgress] = useState(0);
    const [status, setStatus] = useState("");
    const [kind, setKind] = useState("");
    const [log, setLog] = useState("");
    const [loadingBundled, setLoadingBundled] = useState(false);
    const [chromeFallback, setChromeFallback] = useState("");

    const logRef = useRef(null);
    const loaderRef = useRef(null);
    const transportRef = useRef(null);
    const fileInputRef = useRef(null);

    const append = (line) => setLog((p) => p + line + "\n");
    useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [log]);

    const copyCurrentUrl = async (url) => {
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        const textarea = document.createElement('textarea');
        textarea.value = url;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
    };

    const launchInChrome = () => {
      setChromeFallback("");
      openInChrome({
        currentUrl: window.location.href,
        copyText: copyCurrentUrl,
        launch: (url) => { window.location.href = url; },
        isPageVisible: () => document.visibilityState === 'visible',
        onFallback: setChromeFallback,
      });
    };

    // Only the FAILURE half of this banner belongs in the layer.
    //
    // "This browser cannot flash — open it in Chrome" is a screen-scoped
    // warning: it appears on a condition, it blocks the screen's whole
    // purpose, and it carries a recovery action. It floats.
    //
    // Its `hasWebSerial` counterpart is not a notice at all. "Use this only
    // for blank ESP32-S3 boards" is standing context for the tool, true for
    // as long as the screen is open. Floating it would park a permanent card
    // in the corner for the entire visit and spend one of only three visible
    // slots on something that never changes. A banner that is ALWAYS present
    // reserves its space once and never reflows, so it causes none of the
    // movement this layer exists to remove — the region-scoped case, left
    // exactly where it is.
    useEffect(() => {
      if (hasWebSerial) return undefined;
      publishNotice({
        key: 'technician-flash-webserial',
        tone: 'warning',
        title: 'Open this page in Chrome to flash your card.',
        // The result of pressing "Open in Chrome" rides along as the body so
        // it stays attached to the same message instead of a second box.
        body: chromeFallback,
        source: 'technician-flash',
        actions: [{ label: 'Open in Chrome', onSelect: launchInChrome, testId: 'flash-open-in-chrome' }],
      });
      return () => dismissNoticeKey('technician-flash-webserial');
    }, [hasWebSerial, chromeFallback]); // eslint-disable-line react-hooks/exhaustive-deps

    const connect = async () => {
      if (connected) {
        setConnecting(true);
        await disconnectESP(loaderRef.current, transportRef.current);
        loaderRef.current = null;
        transportRef.current = null;
        setConnected(false);
        setConnecting(false);
        setStatus("Disconnected"); setKind(""); append("Disconnected.");
        return;
      }
      setConnecting(true); setStatus("Select serial port…"); setKind("");
      try {
        const { loader, transport, chip } = await connectESP();
        loaderRef.current = loader;
        transportRef.current = transport;
        setConnected(true);
        setStatus(`● ${chip}`); setKind("ok"); append(`Connected: ${chip}`);
      } catch (err) {
        const msg = err?.message ?? String(err);
        setStatus(`✕ ${msg}`); setKind("err"); append(`Connection failed: ${msg}`);
        if (msg.includes('Failed to connect') || msg.includes('sync')) {
          append('→ Automatic USB connection did not complete. Check the cable and selected port, then retry Connect.');
        }
        loaderRef.current = null;
        transportRef.current = null;
      } finally {
        setConnecting(false);
      }
    };

    const useFirmware = async () => {
      setLoadingBundled(true);
      setStatus("Loading Lightweaver firmware…"); setKind("");
      try {
        const release = await loadProductionFirmwareRelease();
        validateProductionInstallRelease(release);
        const { bytes } = release;
        const file = new File([bytes], LIGHTWEAVER_FIRMWARE_NAME, { type: 'application/octet-stream' });
        setFw(file);
        setAddr(DEFAULT_LIGHTWEAVER_FACTORY_FLASH_ADDRESS);
        setErase(true);
        setStatus("Verified Lightweaver firmware selected."); setKind("ok");
        append(`Verified and selected ${LIGHTWEAVER_FIRMWARE_NAME} (${fmtSize(file.size)})`);
      } catch (err) {
        setStatus(`✕ Could not verify Lightweaver firmware: ${err.message}`); setKind("err");
        append(`Signed firmware verification failed: ${err.message}`);
      } finally {
        setLoadingBundled(false);
      }
    };

    const browseFile = (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      setFw(file);
      append(`Selected ${file.name} (${fmtSize(file.size)})`);
    };

    const flash = async () => {
      if (!connected || !fw || flashing || !loaderRef.current) return;
      let address;
      try {
        ({ address } = validateFlashPlan({ address: addr, eraseAll: erase }));
      } catch (err) {
        setStatus(`✕ ${err.message ?? err}`); setKind("err");
        append(`Flash blocked: ${err.message ?? err}`);
        return;
      }
      // Last line of defense before anything touches the chip: whatever is
      // selected (bundled or browsed) must at least be an ESP image.
      try {
        const head = new Uint8Array(await fw.slice(0, 1).arrayBuffer());
        validateFirmwareImage({ bytes: head, size: fw.size });
      } catch (err) {
        setStatus(`✕ ${err.message ?? err}`); setKind("err");
        append(`Flash blocked: ${err.message ?? err}`);
        return;
      }
      setFlashing(true); setProgress(0); setStatus(erase ? "Erasing flash…" : "Flashing…"); setKind("");
      append(`Flashing ${fmtSize(fw.size)} @ 0x${address.toString(16).toUpperCase()}${erase ? "  [erase all]" : ""}…`);
      if (erase) append("Erasing flash — this takes ~15 s…");
      try {
        await flashFirmwareAndRelease({
          loader: loaderRef.current,
          transport: transportRef.current,
          file: fw,
          address,
          eraseAll: erase,
          flashFirmware,
          onProgress: (pct) => {
            setProgress(pct);
            setStatus(`Flashing… ${Math.round(pct * 100)}%`);
          },
        });
        setProgress(1);
        setStatus(FLASH_COMPLETE_RELEASED_STATUS); setKind("ok");
        append(FLASH_COMPLETE_RELEASED_LOG);
      } catch (err) {
        setStatus(`✕ Flash failed: ${err.message ?? err}`); setKind("err");
        append(`Error: ${err.message ?? err}`);
      } finally {
        loaderRef.current = null;
        transportRef.current = null;
        setConnected(false);
        setFlashing(false);
      }
    };

    const canFlash = connected && fw && !flashing && (!erase || eraseConfirmed);
    const canConnect = hasWebSerial && !connecting && !flashing;

    const TechnicianHeading = embedded ? 'h2' : 'h1';

    return (
      <div className={embedded ? 'technician-embedded' : 'screen'}>
        <div className={embedded ? 'technician-embedded-scroll' : 'screen-scroll'}>
          <div className="technician-disclosure">
            <div className="technician-disclosure-label">Technician diagnostics</div>
            <div className="fl">
            <div>
              <div className="eyebrow">Advanced tools</div>
              <TechnicianHeading className="flash-screen-title">Manual firmware tools</TechnicianHeading>
              <p className="flash-screen-intro">Manual firmware files, offsets, erase controls, and the serial log are kept here for trained repair work.</p>
            </div>
            {/* Standing context for the tool, not an event: always present, so
                it reserves its space once and never pushes anything. */}
            {hasWebSerial && (
              <div className="fl-warn ok">
                <span style={ICON16}>{I.info}</span>
                <div>The card ships pre-flashed with Lightweaver firmware. Use this only for blank ESP32-S3 boards or a firmware replacement.</div>
              </div>
            )}
            <div>
              <div className="sec-h"><span className="t">USB connection</span><span className="line" /></div>
              <p>Select the card's USB port when you click Connect. Studio enters the serial loader automatically.</p>
            </div>

            <div>
              <div className="sec-h"><span className="t">Lightweaver firmware</span><span className="line" /></div>
              <div className="card fw-card">
                <p>Use the bundled Lightweaver factory firmware for sellable cards and blank ESP32-S3 boards. Only browse for a file if you were given a specific replacement binary.</p>
                <div className="fw-actions">
                  <button className="btn-lg" onClick={useFirmware} disabled={loadingBundled}>
                    <span style={ICON16}>{I.bolt}</span>{loadingBundled ? "Loading…" : "Use Lightweaver firmware"}
                  </button>
                  <span className="fw-or">or</span>
                  <button className="btn-lg ghost" onClick={() => fileInputRef.current?.click()}>
                    <span style={ICON16}>{I.doc}</span>Browse .bin
                  </button>
                  <input ref={fileInputRef} type="file" accept=".bin" style={{ display: "none" }} onChange={browseFile} />
                </div>
                {fw && <div className="fw-file"><span style={{ width: 14, height: 14, flexShrink: 0 }}>{I.check}</span>{fw.name} ({fmtSize(fw.size)})</div>}
              </div>
            </div>

            <div>
              <div className="sec-h"><span className="t">Flash options</span><span className="line" /></div>
              <div className="card opt-grid">
                <span className="k">Address</span>
                <input className="num-input" style={{ width: 110, textAlign: "left" }} value={addr} onChange={(e) => setAddr(e.target.value)} />
                <span className="k">Erase all</span>
                <label className="ex-check" style={{ margin: 0 }}>
                  <input type="checkbox" checked={erase} onChange={() => { setErase((x) => !x); setEraseConfirmed(false); }} />
                  <span className={"ex-toggle" + (erase ? " on" : "")} />
                  <span className="hint">Wipes the chip first — takes ~15 s. Factory firmware flashes at {DEFAULT_LIGHTWEAVER_FACTORY_FLASH_ADDRESS}; app-only replacements usually flash at {DEFAULT_WLED_APP_FLASH_ADDRESS} with this off.</span>
                </label>
                {erase && (
                  <label className="ex-check" style={{ margin: 0, gridColumn: '1 / -1' }}>
                    <input type="checkbox" checked={eraseConfirmed} onChange={(event) => setEraseConfirmed(event.target.checked)} />
                    <span className="hint"><strong>Final confirmation:</strong> I understand Erase all permanently removes the current card settings.</span>
                  </label>
                )}
              </div>
            </div>

            <div className="fl-run">
              <button className={"btn-lg" + (connected ? " ghost" : "")} onClick={connect} disabled={!canConnect}>
                {connecting ? (connected ? "Disconnecting…" : "Connecting…") : connected ? "Disconnect" : "Connect"}
              </button>
              <button className="btn-lg" onClick={flash} disabled={!canFlash} title={!connected ? "Connect device first" : !fw ? "Select firmware first" : "Flash firmware"}>Flash firmware</button>
              {status && <span className={"stat" + (kind === "ok" ? " ok" : kind === "err" ? " err" : "")}>{status}</span>}
            </div>

            <div className="fl-bar"><div className="fill" style={{ width: `${Math.round(progress * 100)}%` }} /></div>

            <div>
              <div className="sec-h"><span className="t">Log</span><span className="m">{Math.round(progress * 100)}%</span><span className="line" /></div>
              <textarea ref={logRef} className="fl-log" readOnly value={log} placeholder="Connect the card to begin…" />
            </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  function detectInstallerCapabilities() {
    if (typeof navigator === 'undefined') return detectPlatformCapabilities();
    return detectPlatformCapabilities({
      secureContext: globalThis.isSecureContext === true,
      topLevel: globalThis.top === globalThis.self,
      serial: navigator.serial,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    });
  }

  function UnsupportedInstall({ action, onLaunchBridge, embedded = false }) {
    const [bridgeState, setBridgeState] = useState('idle');
    const [returnCode, setReturnCode] = useState('');
    const [returnError, setReturnError] = useState('');
    const bridgeLifecycleState = bridgeState === 'idle' && action.id === 'install-native-bridge'
      ? 'installer-unavailable' : bridgeState;
    let firstStep;
    let showSecureInstaller = false;
    switch (action.id) {
      case 'escape-insecure-card-frame':
        firstStep = 'Open secure Lightweaver Studio in its own top-level tab.';
        showSecureInstaller = true;
        break;
      case 'handoff-supported-device':
        firstStep = 'Open led.mandalacodes.com on a Mac, Windows, or Linux computer.';
        break;
      case 'launch-native-bridge':
      case 'install-native-bridge':
        firstStep = 'Use secure Studio in a browser with USB support, or continue on another supported computer.';
        break;
      case 'needs-safe-recovery':
      case 'needs-card-update':
        firstStep = 'Keep the card powered and use secure Studio on a supported computer.';
        break;
      case 'ready-browser-usb':
        firstStep = 'Return to the secure top-level installer and connect the card by USB.';
        break;
      case 'ready-local-card':
      case 'wrong-card':
      case 'recoverable-failure':
      default:
        firstStep = 'Return to Studio and check the physical card connection.';
        break;
    }

    const UnsupportedHeading = embedded ? 'h2' : 'h1';

    return (
      <div className="card install-handoff" role="status">
        <div className="eyebrow">Your project is safe in Studio</div>
        <UnsupportedHeading>{bridgeLifecycleState === 'installer-unavailable' ? 'Signed Bridge installer unavailable' : action.title}</UnsupportedHeading>
        <p>{action.explanation}</p>
        <ol>
          <li>{firstStep}</li>
          <li>Open this project, then choose <strong>Connect this card</strong>. If the card is new, use <strong>Card is new or needs firmware</strong>.</li>
          <li>Plug the Lightweaver card into that computer by USB.</li>
        </ol>
        {showSecureInstaller && (
          <>
            <p>Your browser only allows USB install from a separate secure top-level tab, so the button below continues in the Lightweaver Studio tab.</p>
            {/* Stable named target ('lightweaver-studio', the same name the
                firmware card page uses for its Studio opens) so repeated
                clicks reuse one Studio tab instead of minting a new unnamed
                tab each time. */}
            <a className="btn-lg" href={SECURE_INSTALLER_URL} target="lightweaver-studio" rel="noopener noreferrer">Open secure installer</a>
          </>
        )}
        {(action.id === 'launch-native-bridge' || action.id === 'install-native-bridge') && (
          <>
            <button
              className="btn-lg"
              type="button"
              disabled={bridgeState === 'opening' || bridgeState === 'waiting-for-bridge' || bridgeState === 'return-pending'}
              onClick={async () => {
                setBridgeState('opening');
                try {
                  // Unsupported browsers may hand the card to Bridge for a
                  // read-only inspection, but must never turn a routine update
                  // into the legacy destructive factory installer.
                  await onLaunchBridge('inspect-compatible-card');
                  setBridgeState('waiting-for-bridge');
                } catch { setBridgeState('error'); }
              }}
            >
              {bridgeState === 'opening' || bridgeState === 'waiting-for-bridge' ? 'Waiting for Lightweaver Bridge…' : bridgeState === 'return-pending' ? 'Return pending…' : 'Open Lightweaver Bridge'}
            </button>
            {bridgeState === 'waiting-for-bridge' && <p>Bridge can inspect the exact card without erasing it. Complete the preserving update in Chrome or another browser with USB support. Keep this tab available, or paste the one-time return code below.</p>}
            {bridgeState === 'return-pending' && <p>Return pending while Studio validates the code and acknowledges the saved Bridge result.</p>}
            <form onSubmit={async event => {
                event.preventDefault();
                setReturnError('');
                setBridgeState('return-pending');
                const channel = createBridgeResultChannel();
                try {
                  await resumeBridgeReturnCode(returnCode, { publish: result => channel.publish(result) });
                  setReturnCode('');
                } catch {
                  setBridgeState('waiting-for-bridge');
                  setReturnError('That return code is invalid, expired, already used, or belongs to another browser profile.');
                } finally { channel.close(); }
              }}>
                <label htmlFor="installer-bridge-return-code">Return code from Bridge</label>
                <input id="installer-bridge-return-code" value={returnCode} onChange={event => setReturnCode(event.target.value)} autoComplete="off" spellCheck="false" maxLength={904} />
                <button type="submit" disabled={!returnCode.trim() || bridgeState === 'return-pending'}>Resume in this tab</button>
            </form>
            {action.id === 'install-native-bridge' && <p>A verified signed installer is not yet available. Studio does not offer an unsigned download.</p>}
            {returnError && <p role="alert">{returnError}</p>}
            {bridgeState === 'error' && <p role="alert">Studio could not save the project and open Bridge. Save the project, then try again.</p>}
          </>
        )}
      </div>
    );
  }

  const USB_RESULT_UNKNOWN_MESSAGE = 'USB transfer ended without a verified result. Do not repeat the update yet. Reconnect this exact card over USB to check the firmware now running.';

  // The uploader can outlive this screen when the owner goes to another tab in Studio.
  let activeWifiUpdateCardId = '';
  const wifiUpdateSubscribers = new Set();
  function subscribeWifiUpdate(listener) {
    wifiUpdateSubscribers.add(listener);
    return () => wifiUpdateSubscribers.delete(listener);
  }
  function wifiUpdateSnapshot() {
    return activeWifiUpdateCardId;
  }
  function setActiveWifiUpdate(cardId) {
    activeWifiUpdateCardId = cardId;
    wifiUpdateSubscribers.forEach(listener => listener());
  }

  const WIFI_READBACK_PHASES = ['commit-pending', 'restarting', 'pending-reboot', 'probation', 'valid'];

  function needsWifiFirmwareReadback(session) {
    return Boolean(session && session.mode !== 'usb' && WIFI_READBACK_PHASES.includes(session.phase));
  }

  function isFullyAcknowledgedLegacyWifiTransfer(session, release, cardId) {
    const manifest = release?.manifest;
    const imageSize = release?.imageBytes?.byteLength;
    return Boolean(session?.phase === 'sending' && session.mode !== 'usb' && session.cardId === cardId
      && manifest && session.targetBuildId === manifest.buildId
      && session.targetBuildNumber === manifest.buildNumber
      && session.targetFirmwareVersion === manifest.firmwareVersion
      && session.ticketSha256 === release.ticketSha256
      && imageSize > 0 && session.acknowledgedBytes === imageSize);
  }

  const UPDATE_PHASE_LABELS = Object.freeze({
    idle: '', confirming: '', preflight: 'Preparing card', sending: 'Sending signed update',
    verifying: 'Verifying update', restarting: 'Restarting card', reconnected: 'Reconnected',
    probation: 'Checking card health', valid: 'Update valid', 'kept-running': 'Kept running firmware',
  });

  const LAN_RECOVERY_BLOCKERS = Object.freeze({
    'wrong-card': 'A different card answered. Check the address for this exact card.',
    'target-mismatch': 'The card is running a different firmware build than the saved USB transfer expected.',
    'project-changed': 'The card reported a different saved project than the USB transfer expected.',
    'boot-unchanged': 'The card still reports its pre-transfer boot. Use Find connected card to inspect and release this exact card over USB, then check the network again.',
  });
  const currentUsbRecoveryBridgeLifecycle = (host, cardId) => pairedUsbRecoveryBridgeLifecycle(
    getCardBridgeState(), { host, cardId, pairedCardId: readPersistedCardIdentity()?.id },
  );

  function PreservingUpdatePanel({
    mode,
    card,
    factoryUpdateReady = false,
    cardLifecycle,
    readiness,
    release,
    recoveryOnly = false,
    releaseStatus,
    wifiReadbackTarget,
    wifiUpdateActive,
    onRetryRelease,
    loaderRef,
    transportRef,
    usbInspectionInvalidRef,
    onUsbReleased,
    onUsbBootstrapComplete,
    onResumeUsbWifi,
    usbJoinedHost = '',
    cardLink,
    onReconnectCard,
    reconnectHost = '',
    onFirmwareRecoveryState,
    onFirmwareSession,
    onVerificationRegion,
    canWebSerialInstall = false,
    onSwitchToUsb,
    onFactoryReset,
    alreadyOnPublishedFirmware = false,
    usbInspectionReady = false,
    usbInspectionError = '',
    usbInspectionBusy = false,
  }) {
    const [confirming, setConfirming] = useState(false);
    const [usbConfirmed, setUsbConfirmed] = useState(false);
    const [phase, setPhase] = useState(() => {
      const session = readFirmwareUpdateSession();
      return !recoveryOnly && session?.usbRecoveryId && session.cardId === card.id
        && ['restarting', 'pending-reboot', 'probation', 'valid'].includes(session.phase) ? 'restarting' : 'idle';
    });
    const updateInFlightRef = useRef(false);
    const [acknowledgedBytes, setAcknowledgedBytes] = useState(0);
    const [error, setError] = useState('');
    const [usbCheckNote, setUsbCheckNote] = useState('');
    const [usbCheckBusy, setUsbCheckBusy] = useState(false);
    const [networkCheckBusy, setNetworkCheckBusy] = useState(false);
    const networkCheckRef = useRef(null);
    const [pairingBusy, setPairingBusy] = useState(false);
    const usbCheckBusyRef = useRef(false);
    const recoveryAttemptRef = useRef(0);
    const [recoveryAttemptVersion, setRecoveryAttemptVersion] = useState(0);
    const [recoveryBlocker, setRecoveryBlocker] = useState('');
    const [rollback, setRollback] = useState(null);
    const [observedUpdateStatus, setObservedUpdateStatus] = useState(null);
    const [alternateFirmware, setAlternateFirmware] = useState(null);
    const [keptFirmware, setKeptFirmware] = useState(null);
    const rolledBackRef = useRef(false);
    const target = recoveryOnly ? card : (wifiReadbackTarget || release?.manifest);
    const pairedBridgeRecoveryHost = mode === 'usb' && cardLink?.transport === 'bridge'
      && cardLink.card?.id === card.id ? cardLink.host : '';
    const discoveredUsbCard = mode === 'usb' && usbJoinedHost && cardLink?.host === usbJoinedHost
      ? cardLink.discoveredCard : null;
    const discoveredUsbCardMatches = discoveredUsbCard?.id === card.id
      && discoveredUsbCard.firmwareVersion === target?.firmwareVersion
      && discoveredUsbCard.buildId === target?.buildId
      && Number(discoveredUsbCard.buildNumber) === Number(target?.buildNumber);
    const savedUpdateSession = readFirmwareUpdateSession();
    const legacyWifiReadback = mode === 'wifi' && !wifiUpdateActive
      && isFullyAcknowledgedLegacyWifiTransfer(savedUpdateSession, release, card.id);
    const wifiReadbackRequired = mode === 'wifi' && savedUpdateSession?.cardId === card.id
      && (legacyWifiReadback || needsWifiFirmwareReadback(savedUpdateSession));
    // The selected USB card owns verification until that read finishes.
    const checkingRestartedCard = !usbCheckBusy && (phase === 'restarting' || (wifiReadbackRequired && phase === 'probation'));
    const wifiWritesBlocked = wifiUpdateActive || wifiReadbackRequired;
    const savedUsbSession = mode === 'usb' ? savedUpdateSession : null;
    const matchingUsbSession = savedUsbSession?.mode === 'usb'
      && savedUsbSession.cardId === card.id && target
      && savedUsbSession.targetBuildId === target.buildId
      && savedUsbSession.targetFirmwareVersion === target.firmwareVersion
      && savedUsbSession.targetBuildNumber === target.buildNumber;
    const canResumeUsbWifi = canWebSerialInstall && !recoveryOnly && matchingUsbSession
      && ['sending', 'verification-unknown', 'restarting', 'pending-reboot', 'probation', 'valid'].includes(savedUsbSession.phase);
    const usbResultUnknown = matchingUsbSession
      && (recoveryOnly || ['sending', 'verification-unknown'].includes(savedUsbSession.phase)
        || (savedUsbSession.usbRecoveryId && phase === 'idle'));
    const usbRecoveryBlocksStart = !usbResultUnknown && hasPendingUsbFirmwareRecovery(card.id);
    useEffect(() => () => { networkCheckRef.current = null; }, []);
    const wifiTransferInterrupted = phase === 'idle' && mode === 'wifi' && !wifiUpdateActive && release
      && savedUpdateSession && savedUpdateSession.mode !== 'usb'
      && savedUpdateSession.cardId === card.id
      && savedUpdateSession.targetBuildId === target.buildId
      && savedUpdateSession.acknowledgedBytes < release.imageBytes.byteLength
      && ['sending', 'transfer-interrupted'].includes(savedUpdateSession.phase);
    const wifiCommitRejected = mode === 'wifi' && savedUpdateSession?.mode !== 'usb'
      && savedUpdateSession?.cardId === card.id && savedUpdateSession.targetBuildId === target?.buildId
      && savedUpdateSession.phase === 'commit-rejected';
    const savedTransferFailureMessage = {
      timeout: 'The card stopped responding during the firmware transfer.',
      'connection-lost': 'Studio lost the connection during the firmware transfer. If Chrome asks to let this site reach devices on your local network, allow it, then try again. The card keeps running its current firmware.',
    }[savedUpdateSession?.transferFailure];
    const interruptedWifiMessage = wifiTransferInterrupted
      ? `Update stopped at ${Math.round(savedUpdateSession.acknowledgedBytes / release.imageBytes.byteLength * 100)}%. ${error || savedTransferFailureMessage || 'Studio lost the transfer before it finished.'}`
      : '';
    const softwareGrantAvailable = mode === 'wifi'
      && cardSupportsSoftwareFirmwareUpdateGrant(readiness);
    // Whether this browser could actually obtain the software grant. The card
    // capability alone is not enough: the public Studio signer must be ready
    // to sign this card's exact challenge before the update can start.
    const [grantService, setGrantService] = useState({ state: 'unknown', reason: '' });
    useEffect(() => {
      if (!softwareGrantAvailable) return undefined;
      if (import.meta.env.DEV) {
        // Fixtures opt into an exact public signer response. The local Vite
        // origin has no Pages Function to sign updates, so absent a fixture it
        // must not claim readiness.
        setGrantService(window.__LW_GRANT_PROBE_RESULT_FOR_TEST__ || { state: 'unavailable', reason: 'no-grant-service' });
        return undefined;
      }
      let active = true;
      probeFirmwareUpdateGrantService().then(result => { if (active) setGrantService(result); });
      return () => { active = false; };
    }, [softwareGrantAvailable]);
    const softwareGrantBlocked = grantService.state === 'unavailable';
    const softwareGrantReady = softwareGrantAvailable && grantService.state === 'ready';
    const actionLabel = mode === 'wifi' ? 'Update over Wi-Fi' : 'Update once over USB';
    // "Update over Wi-Fi" only revealed the real start button and one
    // sentence; start() never reads `confirming` (simpler-journeys C6). A
    // Wi-Fi update the card can take opens on that start button directly,
    // with the binding sentence and the grant checks above it. USB keeps its
    // two steps: the owner must confirm the selected card's ID.
    // F40 (Adrian: "I tried to look for where you're talking about, I don't
    // quite see it"): a card that genuinely cannot take a Wi-Fi update yet
    // (F34/F35's `firmwareUpdateReady: false` bit) still resolves this panel
    // to `mode === 'wifi'`, because the door is capability-and-connection
    // gated, not readiness-gated — correctly, since the card CAN take a
    // network update once the bit clears. What was missing is a door OUT: the
    // one-time USB path (`runPreservingUsbBootstrap`) was never offered from
    // here, so a card in this state looked like a dead end.
    const cardCannotTakeWifiUpdate = mode === 'wifi' && readiness?.firmwareUpdateReady === false;
    const showConfirm = confirming || (mode === 'wifi' && Boolean(release) && !alreadyOnPublishedFirmware && !cardCannotTakeWifiUpdate);
    // Once the card is verified back on the target build, the one continue
    // button goes where the owner was when the update interrupted them
    // (recorded by the footer chip, Connection Center and Setup through
    // rememberCardReturnIntent), else the journey's own destination, else
    // Patterns. Pressed, never automatic; the label names the destination.
    const verifiedBlankCard = phase === 'reconnected'
      && classifyCardReadiness(readiness, { expectedCardId: card.id }).state === 'blank';
    const continueDestination = phase === 'reconnected'
      ? verifiedBlankCard
        ? { hash: '#screen=card&section=setup', label: 'Set up lights' }
        : cardReturnDestination({ cardId: card.id, resumeDestination: 'patterns' })
      : null;
    const phaseLabel = mode === 'usb' && phase === 'verifying'
      ? 'Upload complete · checking the saved update'
      : phase === 'restarting' && savedUpdateSession?.phase === 'commit-pending'
        ? 'Checking whether the card installed the update'
        : UPDATE_PHASE_LABELS[phase] || '';
    const installedLabel = keptFirmware ? `${keptFirmware.firmwareVersion} · ${formatFirmwareBuildLabel(keptFirmware)}`
      : usbResultUnknown ? 'Not verified after USB transfer' : phase === 'reconnected' && target
      ? `${target.firmwareVersion} · ${formatFirmwareBuildLabel(target)}` : card.recovering
      ? wifiTransferInterrupted ? 'Awaiting card readback' : 'Checking restarted card…'
      : `${card.firmwareVersion || 'unknown'} · ${formatFirmwareBuildLabel(card)}`;
    const targetLabel = target ? `${target.firmwareVersion} · ${formatFirmwareBuildLabel(target)}` : 'Verifying signed release…';
    const onProgress = event => {
      setAcknowledgedBytes(Number(event?.acknowledgedBytes || 0));
      if (event?.phase === 'preflight') setPhase('preflight');
      else if (event?.phase === 'sending') setPhase('sending');
      else if (event?.phase === 'verifying') setPhase('verifying');
      else if (event?.phase === 'restarting' || event?.phase === 'pending-reboot') setPhase('restarting');
      else if (event?.phase === 'probation') setPhase('probation');
      else if (event?.phase === 'valid') setPhase('restarting');
      else if (event?.phase === 'rolled-back') {
        setRollback({
          restoredBuildNumber: Number(event.restoredBuildNumber) || null,
          reason: String(event.rollbackReason || 'health-check-failed').slice(0, 96),
        });
        setPhase('rolled-back');
      }
    };

    useEffect(() => {
      if (!onFirmwareRecoveryState) return undefined;
      if (phase === 'rolled-back') {
        onFirmwareRecoveryState({ phase: 'rolled-back', reason: rollback?.reason || 'health-check-failed' });
      } else if (['preflight', 'sending', 'verifying'].includes(phase)) {
        onFirmwareRecoveryState({ phase });
      } else if (['restarting', 'probation'].includes(phase)) {
        onFirmwareRecoveryState({ phase });
      } else if (phase !== 'reconnected' && phase !== 'kept-running' && error) {
        onFirmwareRecoveryState({ phase: 'blocked', reason: recoveryBlocker || error });
      } else if (wifiTransferInterrupted) {
        onFirmwareRecoveryState({ phase: 'blocked', reason: 'transfer-interrupted' });
      } else {
        onFirmwareRecoveryState(null);
      }
      return undefined;
    }, [error, onFirmwareRecoveryState, phase, recoveryBlocker, rollback?.reason, wifiTransferInterrupted]);

    useEffect(() => {
      if (!target || usbCheckBusy) return;
      let session = readFirmwareUpdateSession();
      if (!session || session.cardId !== card.id
        || session.targetBuildId !== target.buildId
        || session.targetFirmwareVersion !== target.firmwareVersion) return;
      // The managed post-write poll or an explicit LAN check settles shared
      // recovery. A pre-existing link snapshot may predate USB ownership.
      if (session.usbRecoveryId) return;
      // Older Studio could send commit while retaining the last upload acknowledgement.
      if (legacyWifiReadback && !activeWifiUpdateCardId
        && isFullyAcknowledgedLegacyWifiTransfer(session, release, card.id)) {
        try {
          session = saveFirmwareUpdateSession({ ...session, phase: 'commit-pending' });
          onFirmwareSession?.(session);
        } catch {
          setError('Studio could not save the firmware check. Keep the card powered and reopen the updater.');
          setPhase('idle');
          return;
        }
      }
      const updateStatus = readiness?.firmwareUpdate || observedUpdateStatus || {};
      const result = correlateFirmwareUpdateRecovery(session, updateStatus, readiness || {});
      if (result.phase === 'rolled-back') {
        setRollback({ restoredBuildNumber: result.restoredBuildNumber, reason: result.reason });
        setPhase('rolled-back');
      } else if (result.phase === 'probation' && (!wifiReadbackRequired || phase === 'restarting')) {
        setPhase('probation');
      } else if (result.ok && result.phase === 'valid') {
        // A card that came back after the recovery deadline already painted the
        // timeout alert, which renders unconditionally. Clear it here or the
        // owner is shown a success and a failure for the same update at once.
        setError('');
        setConfirming(false);
        setUsbConfirmed(false);
        setPhase('reconnected');
        onFirmwareRecoveryState?.({ phase: 'reconnected', session, readiness, updateStatus });
        clearFirmwareUpdateSessionIfMatches(session);
      } else if (wifiReadbackRequired) {
        if (phase === 'idle' && !error) setPhase('restarting');
      } else if (phase === 'idle' && !error
        && ['restarting', 'pending-reboot', 'probation', 'valid', 'rolled-back'].includes(session.phase)) {
        setPhase(session.phase === 'probation' ? 'probation' : 'restarting');
      }
    }, [card.id, error, legacyWifiReadback, observedUpdateStatus, onFirmwareRecoveryState, onFirmwareSession,
      phase, readiness, release, target, usbCheckBusy, wifiReadbackRequired]);

    useEffect(() => {
      const session = readFirmwareUpdateSession();
      if (!session || !target || wifiReadbackRequired || session.cardId !== card.id || session.targetBuildId !== target.buildId) return undefined;
      const authority = getActiveCardTransportAuthority(readiness?.host || '')
        || getActiveCardTransportAuthority();
      if (!authority) return undefined;
      let active = true;
      readFirmwareUpdateStatus(authority)
        .then(status => { if (active) setObservedUpdateStatus(status); })
        .catch(() => {});
      return () => { active = false; };
    }, [card.id, readiness?.host, target, wifiReadbackRequired]);

    useEffect(() => {
      if (!checkingRestartedCard || !target) return undefined;
      const session = readFirmwareUpdateSession();
      if (!session || session.cardId !== card.id || session.targetBuildId !== target.buildId) return undefined;
      const configured = import.meta.env.DEV ? Number(window.__LW_PRESERVING_RECONNECT_TIMEOUT_MS__) : 0;
      const timeoutMs = Number.isFinite(configured) && configured > 0 ? configured : 45_000;
      const authorities = new Map();
      const recoveryAttempt = recoveryAttemptRef.current;
      const hosts = [
        pairedBridgeRecoveryHost,
        usbJoinedHost,
        reconnectHost,
        readiness?.host,
        readStoredCardHost(),
        ...readStoredCardHostHistory(),
        'lightweaver.local',
      ];
      const recoveryLifetime = new AbortController();
      recoverFirmwareUpdate({
        session,
        hosts,
        timeoutMs,
        connect: async (host, { expectedCardId, signal }) => {
          const probeSignal = AbortSignal.any([signal, recoveryLifetime.signal]);
          probeSignal.throwIfAborted();
          if (session.usbRecoveryId && currentUsbRecoveryBridgeLifecycle(host, expectedCardId) !== null) return;
          const authority = await connectCardTransport({ host, expectedCardId, signal: probeSignal });
          probeSignal.throwIfAborted();
          if (!authority?.connected) throw new Error(authority?.reason || 'card-unreachable');
          authorities.set(host, authority);
          return authority;
        },
        readSnapshot: async (host, { signal }) => {
          const probeSignal = AbortSignal.any([signal, recoveryLifetime.signal]);
          const read = async () => {
            probeSignal.throwIfAborted();
            const bridgeLifecycle = session.usbRecoveryId ? currentUsbRecoveryBridgeLifecycle(host, session.cardId) : null;
            if (bridgeLifecycle !== null) {
              const status = await readCardStatusEnvelope({ host, transport: 'bridge' });
              probeSignal.throwIfAborted();
              if (currentUsbRecoveryBridgeLifecycle(host, session.cardId) !== bridgeLifecycle) return null;
              return { readiness: status, updateStatus: status.firmwareUpdate, host, bridgeLifecycle };
            }
            const authority = authorities.get(host) || getActiveCardTransportAuthority(host);
            if (!authority) throw new Error('card-unreachable');
            const freshReadiness = await authority.revalidate({ signal: probeSignal });
            probeSignal.throwIfAborted();
            let updateStatus = {};
            try { updateStatus = await readFirmwareUpdateStatus(authority, { signal: probeSignal }); } catch { /* runtime-known-good fallback remains valid */ }
            probeSignal.throwIfAborted();
            return { readiness: freshReadiness, updateStatus };
          };
          return session.usbRecoveryId ? withUsbFirmwareRecoveryLock(session.cardId, read) : read();
        },
      }).then(async result => {
        if (recoveryLifetime.signal.aborted || recoveryAttempt !== recoveryAttemptRef.current || usbCheckBusyRef.current) return;
        if (result.state === 'reconnected') {
          if (session.usbRecoveryId) {
            const { host, bridgeLifecycle } = result.snapshot;
            const cleared = await withUsbFirmwareRecoveryLock(session.cardId, lock => (
              !recoveryLifetime.signal.aborted && recoveryAttempt === recoveryAttemptRef.current && !usbCheckBusyRef.current
              && readFirmwareUpdateSession()?.usbRecoveryId === session.usbRecoveryId
              && (bridgeLifecycle === undefined || currentUsbRecoveryBridgeLifecycle(host, session.cardId) === bridgeLifecycle)
              && clearFirmwareUpdateSessionIfMatches(session, { lock })
            ));
            if (!cleared || recoveryLifetime.signal.aborted) return;
          } else {
            clearFirmwareUpdateSessionIfMatches(session);
          }
          onFirmwareRecoveryState?.({ phase: 'reconnected', session, ...result.snapshot });
          setObservedUpdateStatus(result.snapshot?.updateStatus || null);
          setPhase('reconnected');
          setError('');
          setRecoveryBlocker('');
          return;
        }
        if (result.state === 'rolled-back') {
          setRollback({
            restoredBuildNumber: result.correlation?.restoredBuildNumber || null,
            reason: result.correlation?.reason || 'health-check-failed',
          });
          setPhase('rolled-back');
          return;
        }
        if (result.state === 'commit-rejected') {
          const current = readFirmwareUpdateSession();
          if (current?.phase !== 'commit-pending' || current.mode === 'usb'
            || current.cardId !== session.cardId || current.previousBootId !== session.previousBootId
            || current.ticketSha256 !== session.ticketSha256
            || current.expectedProjectHead !== session.expectedProjectHead
            || current.expectedProjectFingerprint !== session.expectedProjectFingerprint) return;
          onFirmwareSession?.(saveFirmwareUpdateSession({ ...current, phase: 'commit-rejected' }));
          setError(`The card could not finish installing the Wi-Fi update. ${result.reason}`);
          setPhase('idle');
          return;
        }
        const detail = wifiReadbackRequired
          ? result.state === 'blocked'
            ? `Studio could not verify the result of the Wi-Fi update (${result.reason}). Reconnect this exact card and check its running firmware.`
            : 'Studio could not verify the result of the Wi-Fi update. Keep the card powered and check its running firmware again.'
          : result.state === 'blocked'
            ? `Studio blocked recovery because ${result.reason}. Reconnect the exact card and review the saved project before retrying.`
            : 'Studio could not verify the restarted card in time. Keep the card powered, reconnect this exact card, and resume the preserving update check. Your saved card data was not erased.';
        setError(detail);
        setRecoveryBlocker(result.state === 'blocked' ? result.reason : '');
        setConfirming(false);
        setUsbConfirmed(false);
        setPhase('idle');
      }).catch(cause => {
        if (recoveryLifetime.signal.aborted || recoveryAttempt !== recoveryAttemptRef.current || usbCheckBusyRef.current) return;
        setError(cause?.message || 'Studio could not resume the saved firmware update safely.');
        setRecoveryBlocker('');
        setPhase('idle');
      });
      return () => { recoveryLifetime.abort(); };
    }, [card.id, checkingRestartedCard, onFirmwareRecoveryState, onFirmwareSession, pairedBridgeRecoveryHost,
      readiness?.host, reconnectHost, target, recoveryAttemptVersion, usbJoinedHost, wifiReadbackRequired]);

    const checkRunningFirmwareOnNetwork = async (keepRunning = false) => {
      if (!usbResultUnknown || networkCheckRef.current || usbCheckBusyRef.current) return;
      const expectedAlternate = keepRunning ? alternateFirmware : null;
      if (keepRunning && !expectedAlternate) return;
      const session = savedUsbSession;
      if (!recoveryOnly && session.ticketSha256 !== release.ticketSha256) {
        setError('The saved USB transfer no longer matches the signed firmware release.');
        return;
      }
      const observedHost = [readiness?.host, reconnectHost, readStoredCardHost()]
        .filter(Boolean).map(normalizeCardHost).find(isLocalCardHost);
      const candidates = candidateCardHosts(observedHost);
      const preferredHost = observedHost || candidates.find(isLocalCardHost);
      const hosts = [preferredHost, ...candidates];
      const check = {};
      networkCheckRef.current = check;
      setNetworkCheckBusy(true);
      setError('');
      setRecoveryBlocker('');
      setUsbCheckNote('');
      setAlternateFirmware(null);
      try {
        const currentBridge = getCardBridgeState();
        const reusableBridge = currentBridge.connected && currentBridge.verified && currentBridge.host === preferredHost;
        const bridge = !canPushDirectlyToCard() && ((reusableBridge && onReconnectCard?.(preferredHost, { background: true }))
          || onReconnectCard?.(preferredHost));
        const verify = async lock => {
          let lastSnapshot;
          const result = await recoverFirmwareUpdate({
            session,
            hosts,
            timeoutMs: 10_000,
            allowUsbAcknowledgement: Boolean(session.usbRecoveryId),
            connect: () => {}, // The user gesture above opens the bridge once; retries only read status.
            readSnapshot: async host => {
              if (networkCheckRef.current !== check) return null;
              const transport = bridge && host === preferredHost ? 'bridge' : 'direct';
              const status = await readCardStatusEnvelope({ host, transport, timeoutMs: 1500 });
              lastSnapshot = { readiness: status, updateStatus: status.firmwareUpdate, host, transport };
              return lastSnapshot;
            },
          });
          if (networkCheckRef.current !== check) return;
          const { alternate } = result;
          if (keepRunning && (!alternate || Object.keys(expectedAlternate).some(key => expectedAlternate[key] !== alternate[key]))) {
            setError('The last running firmware or project readback changed. Check this card again before keeping its current firmware.');
            return;
          }
          if (result.state === 'reconnected' || keepRunning) {
            const remembered = readPersistedCardIdentity();
            if ((remembered?.id && remembered.id !== session.cardId)
              || ((session.usbRecoveryId || readFirmwareUpdateSession()) && !clearFirmwareUpdateSessionIfMatches(session, { lock }))) {
              setError('The remembered card or saved recovery changed while Studio was checking. Review the active card before trying again.');
              return;
            }
            const { snapshot } = result;
            const { readiness: status, host, transport } = snapshot;
            persistCardIdentity({
              ...remembered, id: session.cardId, firmwareVersion: status.firmwareVersion,
              buildId: status.buildId, buildNumber: status.buildNumber,
            });
            reportCardStatusEnvelope({ host, transport, status });
            onFirmwareRecoveryState?.(keepRunning ? { phase: 'reconnected' } : { phase: 'reconnected', session, ...snapshot });
            if (keepRunning) setKeptFirmware(alternate);
            setPhase(keepRunning ? 'kept-running' : 'reconnected');
            return;
          }
          if (alternate) {
            setAlternateFirmware(alternate);
            setError('The card is running a different firmware build than the saved USB transfer expected.');
            return;
          }
          if (result.state === 'rolled-back') {
            rolledBackRef.current = true;
            setRollback({ restoredBuildNumber: result.correlation.restoredBuildNumber, reason: result.correlation.reason });
            setPhase('rolled-back');
            return;
          }
          const reason = result.state === 'timeout' && lastSnapshot
            ? correlateFirmwareUpdateRecovery(session, lastSnapshot.updateStatus || {}, lastSnapshot.readiness).reason
            : result.reason;
          setRecoveryBlocker(result.state === 'blocked' ? result.reason : '');
          setError(LAN_RECOVERY_BLOCKERS[reason]
            || 'Studio could not verify the saved USB transfer over the local network. Keep the card powered and try the network check again.');
        };
        if (session.usbRecoveryId) await withUsbFirmwareRecoveryLock(session.cardId, verify);
        else await verify();
      } catch (cause) {
        if (networkCheckRef.current === check) {
          setError(cause?.message || 'Studio could not check the running firmware over the local network.');
        }
      } finally {
        if (networkCheckRef.current === check) {
          networkCheckRef.current = null;
          setNetworkCheckBusy(false);
        }
      }
    };

    const start = async () => {
      if (updateInFlightRef.current || phase !== 'idle' || recoveryOnly) return;
      if (activeWifiUpdateCardId || (mode === 'wifi' && (alreadyOnPublishedFirmware || wifiReadbackRequired))) return;
      if (mode === 'usb' && !usbInspectionReady) return;
      if (!release || (mode === 'wifi' ? !softwareGrantReady : !usbConfirmed)) return;
      if (hasPendingUsbFirmwareRecovery(card.id)
        || (mode === 'usb' && ['sending', 'verification-unknown'].includes(readFirmwareUpdateSession()?.phase))) {
        setConfirming(false);
        setError('The previous USB update result is unknown. Check the exact running firmware before another update.');
        return;
      }
      // A second click can arrive before React removes the start button.
      updateInFlightRef.current = true;
      if (mode === 'wifi') setActiveWifiUpdate(card.id);
      let selectedPort = null;
      try {
        setError('');
        setRecoveryBlocker('');
        setPhase('preflight');
        if (mode === 'wifi') {
          const testFactory = import.meta.env.DEV && window.__LW_CREATE_FIRMWARE_UPDATER_FOR_TEST__;
          let authority = getActiveCardTransportAuthority(readiness?.host || '')
            || getActiveCardTransportAuthority();
          if (factoryUpdateReady && !testFactory) {
            // The card-page bridge proves which factory card is answering, but
            // it cannot relay update writes. Acquire the existing direct
            // transport through a fresh exact-card status read before preflight.
            const direct = await connectCardTransport({ host: reconnectHost, expectedCardId: card.id });
            if (!direct?.connected) {
              throw new Error('This browser cannot reach this card directly for a Wi-Fi update. Keep its setup page open, or use the preserving USB update.');
            }
            authority = direct;
            const status = direct.readiness || {};
            const freshFactory = classifyCardReadiness(status, { expectedCardId: card.id });
            if (direct.cardId !== card.id || direct.bootId !== readiness?.bootId
              || direct.card?.firmwareVersion !== card.firmwareVersion
              || direct.card?.buildId !== card.buildId
              || freshFactory.state !== 'blank' || freshFactory.runtimePhase !== 'factory'
              || status.firmwareUpdateReady !== true
              || status.capabilities?.firmwareUpdate?.version !== 1
              || status.capabilities.firmwareUpdate.network !== true) {
              throw new Error('The card changed since Studio opened this update. Reconnect the exact card and review its firmware before retrying.');
            }
          }
          if (!testFactory && authority?.cardId !== card.id) throw new Error('Reconnect this exact card before updating over Wi-Fi.');
          const softwareGrant = testFactory
            ? window.__LW_SOFTWARE_UPDATE_GRANT_FOR_TEST__ || {
              grantPayload: '{"test":"software-update-grant"}', grantSignature: 'A'.repeat(86),
            }
            : await requestSoftwareFirmwareUpdateGrant({ authority, release });
          const makeUpdater = testFactory || createCardFirmwareUpdater;
          const updater = makeUpdater({
            authority,
            release,
            softwareGrant,
            projectFingerprint: readiness?.projectFingerprint || '',
            onProgress,
          });
          await updater.preflight();
          onFirmwareSession?.(readFirmwareUpdateSession());
          await updater.begin();
          onFirmwareSession?.(readFirmwareUpdateSession());
          await updater.send();
          onFirmwareSession?.(readFirmwareUpdateSession());
          setPhase('verifying');
          const commit = updater.commit();
          onFirmwareSession?.(readFirmwareUpdateSession());
          await commit;
          onFirmwareSession?.(readFirmwareUpdateSession());
          setPhase('restarting');
        } else {
          const testBootstrap = import.meta.env.DEV && window.__LW_RUN_PRESERVING_USB_BOOTSTRAP_FOR_TEST__;
          if (!testBootstrap && (usbInspectionInvalidRef?.current || !loaderRef.current || !transportRef.current)) {
            throw new Error('USB inspection was interrupted. Select this exact USB card again before updating. Nothing was written.');
          }
          selectedPort = transportRef.current?.device || null;
          await withUsbFirmwareRecoveryLock(card.id, async lock => {
            const started = beginUsbFirmwareUpdateSession({
              cardId: card.id,
              previousBootId: readiness?.cardId === card.id ? readiness.bootId || '' : '',
              expectedProjectHead: readiness?.cardId === card.id ? readiness.projectHead || '' : '',
              expectedProjectFingerprint: readiness?.cardId === card.id ? readiness.projectFingerprint || '' : '',
              targetFirmwareVersion: target.firmwareVersion,
              targetBuildId: target.buildId,
              targetBuildNumber: target.buildNumber,
              ticketSha256: release.ticketSha256,
            }, { lock });
            onFirmwareSession?.(started);
            const runBootstrap = testBootstrap || runPreservingUsbBootstrap;
            await runBootstrap({
              loader: loaderRef.current,
              transport: transportRef.current,
              evidence: {
                ...card,
                chipName: card.chipName,
                flashBytes: card.flashBytes,
                source: card.source,
                installedAppOffset: 0x10000,
              },
              release,
              writeApplication: writeApplicationWithoutReset,
              resetIntoApp: resetEspIntoApp,
              disconnect: disconnectESP,
              onProgress: event => {
                setPhase(event.phase === 'updating' ? 'sending' : event.phase);
                setAcknowledgedBytes(Math.round((event.progress || 0) * release.imageBytes.byteLength));
              },
            });
            onFirmwareSession?.(saveFirmwareUpdateSession({
              ...started,
              phase: 'restarting',
              acknowledgedBytes: release.imageBytes.byteLength,
            }));
          });
          loaderRef.current = null;
          transportRef.current = null;
          onUsbReleased?.();
          setPhase('restarting');
          if (selectedPort && onUsbBootstrapComplete) {
            try { await onUsbBootstrapComplete({ port: selectedPort }); }
            catch { setError('The signed update was written and checked, but USB Wi-Fi setup did not open. Select the same USB card again below.'); }
            return;
          }
          try { await onReconnectCard?.(reconnectHost); } catch { /* bounded status wait reports the actionable failure */ }
        }
      } catch (cause) {
        if (mode === 'wifi') {
          const saved = readFirmwareUpdateSession();
          onFirmwareSession?.(saved);
          if (saved?.cardId === card.id && needsWifiFirmwareReadback(saved)) {
            setPhase('restarting');
            return;
          }
        }
        if (mode === 'usb' && cause?.code === 'usb-update-verification-unknown') {
          const nestedCause = cause?.cause?.cause || cause?.cause || cause;
          const originalFailure = String(nestedCause?.message || cause?.message || 'USB transfer verification did not finish')
            .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180);
          const saved = readFirmwareUpdateSession();
          if (saved?.mode === 'usb' && saved.cardId === card.id && saved.targetBuildId === target?.buildId) {
            onFirmwareSession?.(saveFirmwareUpdateSession({ ...saved, phase: 'verification-unknown' }));
          }
          loaderRef.current = null;
          transportRef.current = null;
          if (usbInspectionInvalidRef) usbInspectionInvalidRef.current = true;
          onUsbReleased?.();
          setConfirming(false);
          setUsbConfirmed(false);
          setPhase('restarting');
          if (selectedPort && onUsbBootstrapComplete) {
            usbCheckBusyRef.current = true;
            setUsbCheckBusy(true);
            try {
              const recovery = await onUsbBootstrapComplete({ port: selectedPort });
              if (recovery?.verified) {
                setError('');
                if (!recovery.wifiReady) {
                  setUsbCheckNote('USB confirmed this exact card is running the new firmware. It already has Wi-Fi or a project; reconnect its card page to finish checking setup.');
                }
                return;
              }
            } catch (recoveryError) {
              const recoveryDetail = String(recoveryError?.message || 'same-card runtime verification did not complete')
                .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 140);
              setPhase('idle');
              setError(`USB transfer verification did not finish (${originalFailure}). Same-card runtime recovery did not verify (${recoveryDetail}). Do not repeat the update; check the exact running firmware over USB.`);
              return;
            } finally {
              usbCheckBusyRef.current = false;
              setUsbCheckBusy(false);
            }
          }
          setPhase('idle');
          setError(`USB transfer verification did not finish (${originalFailure}). Do not repeat the update yet. Reconnect this exact card over USB to check the firmware now running.`);
          return;
        }
        setError(cause?.message || String(cause));
        setPhase('idle');
      } finally {
        updateInFlightRef.current = false;
        if (mode === 'wifi') setActiveWifiUpdate('');
      }
    };

    // The one-button card update prompt asks for the update to begin as soon as
    // the same conditions that render the start button hold. The flag is only
    // consumed then, so a grant check still loading does not eat it.
    const autostartedRef = useRef(false);
    const wifiStartButtonShown = !recoveryOnly && !usbResultUnknown && !usbRecoveryBlocksStart && !wifiWritesBlocked
      && showConfirm && phase === 'idle' && mode === 'wifi' && softwareGrantReady
      && !wifiTransferInterrupted && !wifiCommitRejected;
    useEffect(() => {
      if (autostartedRef.current || !wifiStartButtonShown) return;
      if (!consumeCardUpdateAutostart(card.id)) return;
      autostartedRef.current = true;
      start();
    });

    const resumeUsbAction = canResumeUsbWifi && phase !== 'reconnected' ? (
          <button className="btn" type="button" data-testid="preserving-usb-wifi-resume" disabled={usbCheckBusy || networkCheckBusy || usbInspectionBusy} onClick={() => {
            if (usbCheckBusyRef.current || networkCheckRef.current) return;
            usbCheckBusyRef.current = true;
            recoveryAttemptRef.current += 1;
            setRecoveryAttemptVersion(recoveryAttemptRef.current);
            setUsbCheckBusy(true);
            setError('');
            setUsbCheckNote('');
            setPhase('idle');
            void Promise.resolve().then(() => onResumeUsbWifi?.()).then(result => {
              if (result?.verified) {
                usbCheckBusyRef.current = false;
                setPhase('restarting');
                if (!result.wifiReady) setUsbCheckNote('USB confirmed this exact card is running the new firmware. It already has Wi-Fi or a project; reconnect its card page to finish checking setup.');
              }
            }).catch(cause => {
              setError(cause?.message || 'Could not verify the updated card over USB. The update result remains unknown.');
              setPhase('idle');
            }).finally(() => { usbCheckBusyRef.current = false; setUsbCheckBusy(false); });
          }}>
            {usbCheckBusy ? 'Checking card…' : usbResultUnknown ? 'Check running firmware over USB' : 'Resume Wi-Fi setup with USB'}
          </button>
        ) : null;

    return (
      <section className="card install-action-card preserving-update-panel" data-testid="preserving-update-panel" data-card-lifecycle={cardLifecycle?.state || 'unknown'} aria-live="polite">
        <div className="install-action-copy">
          <h2>On this card</h2>
          <p><strong>Keeps Wi-Fi, project, patterns, wiring, and settings.</strong>{mode === 'usb' ? ' Future updates use Wi-Fi.' : ''}</p>
          <dl className="card-acknowledged-facts">
            <dt>Card</dt><dd>{card.id}</dd>
            <dt>Installed</dt>
            <dd className={usbResultUnknown ? 'preserving-installed-recovery' : ''}>
              {usbResultUnknown ? <div className="preserving-usb-recovery" data-testid="preserving-usb-recovery" ref={onVerificationRegion} role="group" aria-label="Verify running firmware" tabIndex={-1}>
                <strong>{installedLabel}</strong>
                <p role={error ? 'alert' : 'status'}>{error && error !== USB_RESULT_UNKNOWN_MESSAGE
                  ? error
                  : 'Reconnect this exact card to check its running firmware before another update.'}</p>
                {phase !== 'rolled-back' && <button className="btn" type="button" disabled={networkCheckBusy || usbCheckBusy || usbInspectionBusy} onClick={() => checkRunningFirmwareOnNetwork()}>
                  {networkCheckBusy ? 'Checking card over the local network…' : 'Check running firmware over local network'}
                </button>}
                {alternateFirmware && (
                  <>
                    <p>The card is running {alternateFirmware.firmwareVersion} · {formatFirmwareBuildLabel(alternateFirmware)}. The previous transfer is still unverified.</p>
                    <button className="btn" type="button" onClick={() => checkRunningFirmwareOnNetwork(true)} disabled={networkCheckBusy || usbCheckBusy || usbInspectionBusy}>Keep running firmware</button>
                  </>
                )}
                {resumeUsbAction}
              </div> : installedLabel}
            </dd>
            <dt>{recoveryOnly ? 'USB transfer target' : 'New'}</dt>
            <dd className="preserving-release-fact">
              <span>{!recoveryOnly && !wifiReadbackTarget && releaseStatus?.state === 'error' ? 'Update unavailable' : targetLabel}</span>
              {!recoveryOnly && (!wifiReadbackTarget || release?.manifest.buildId === wifiReadbackTarget.buildId) && (
                <div className={`preserving-release-status ${releaseStatus?.state || 'loading'}`} role="status" data-testid="preserving-release-status">
                  {release && 'Verified official update'}
                  {releaseStatus?.state === 'error' && <>
                    <span>Signed preserving update could not be verified. {releaseStatus.error}</span>
                    <button className="btn" type="button" onClick={onRetryRelease}>Retry official firmware</button>
                  </>}
                </div>
              )}
            </dd>
          </dl>
          {readiness?.projectHead && <details className="preserving-update-details">
            <summary>Update details</summary>
            <p>Project head: {readiness.projectHead}</p>
          </details>}
        </div>
        {usbRecoveryBlocksStart && phase === 'idle' && (
          <p className="preserving-update-notice" role="status">An earlier USB transfer for this card still needs verification before another update can start.</p>
        )}
        {wifiUpdateActive && !wifiReadbackRequired && phase === 'idle' && (
          <p role="status">The Wi-Fi update is still in progress.</p>
        )}
        {!recoveryOnly && !usbResultUnknown && !usbRecoveryBlocksStart && !wifiWritesBlocked && !showConfirm && phase === 'idle' && (
          <div className="preserving-update-choice">
            {mode === 'usb' && !usbInspectionReady ? (
              <p className="preserving-update-notice" role={usbInspectionError ? 'alert' : 'status'} data-testid="preserving-usb-inspection-required">
                {usbInspectionError || 'Select and verify this exact USB card before starting the preserving update.'}
              </p>
            ) : mode === 'wifi' && alreadyOnPublishedFirmware ? (
              <p className="preserving-update-notice" role="status" data-testid="preserving-update-current-build">
                The reported firmware revision matches the signed release.
              </p>
            ) : cardCannotTakeWifiUpdate ? (
              <p className="preserving-update-notice" role="status" data-testid="preserving-update-usb-required-notice">
                This card needs USB for this update. Future updates can use Wi-Fi.
              </p>
            ) : mode === 'usb' ? <p>Keep the USB cable connected during the update.</p> : null}
            {(mode === 'usb' && !usbInspectionReady) || (mode === 'wifi' && alreadyOnPublishedFirmware) ? null : cardCannotTakeWifiUpdate && canWebSerialInstall ? (
              <button
                className="btn-lg"
                type="button"
                data-testid="preserving-update-primary-action"
                onClick={onSwitchToUsb}
              >
                Continue with USB
              </button>
            ) : cardCannotTakeWifiUpdate ? (
              <p className="preserving-update-usb-unavailable">USB update needs Chrome or Edge on a computer.</p>
            ) : (
              <button
                className="btn-lg"
                type="button"
                disabled={!release}
                data-testid="preserving-update-primary-action"
                onClick={() => setConfirming(true)}
              >
                {actionLabel}
              </button>
            )}
            {mode === 'wifi' && (alreadyOnPublishedFirmware || !cardCannotTakeWifiUpdate) && canWebSerialInstall && <details className="preserving-update-details preserving-update-alternative">
              <summary>Need another way?</summary>
              <button className="btn" type="button" data-testid="preserving-update-secondary-action" onClick={onSwitchToUsb}>{alreadyOnPublishedFirmware ? 'Reinstall this build over USB while keeping card data' : 'Use USB instead'}</button>
            </details>}
          </div>
        )}
        {!recoveryOnly && !usbResultUnknown && !usbRecoveryBlocksStart && !wifiWritesBlocked && showConfirm && phase === 'idle' && (
          <div className="install-confirm-action">
            {mode === 'wifi' ? (
              <>
                {softwareGrantReady && <p>Studio securely binds this signed update to this exact card, project, and browser session.</p>}
                {softwareGrantReady && <button className="btn-lg" type="button" onClick={start}>
                  {wifiTransferInterrupted || wifiCommitRejected ? 'Retry Wi-Fi update' : 'Start secure Wi-Fi update'}
                </button>}
                {grantService.state === 'unknown' && softwareGrantAvailable && <p role="status">Checking secure update authorization…</p>}
                {!softwareGrantAvailable && <p role="status">This card cannot authorize a Wi-Fi update through Studio. Use the preserving USB update on a computer with Chrome or Edge.</p>}
                {softwareGrantBlocked && softwareGrantAvailable && (
                  <div className="install-release" role="status" data-testid="software-grant-blocked">
                    <span>{grantService.reason === 'no-grant-service'
                      ? 'This Studio has no firmware update service. Open led.mandalacodes.com and reconnect this exact card, or use preserving USB update.'
                      : 'Studio cannot reach its firmware update service right now. Check the connection and try again, or use preserving USB update.'}</span>
                    <button className="btn" type="button" onClick={() => {
                      setGrantService({ state: 'unknown', reason: '' });
                      void probeFirmwareUpdateGrantService().then(setGrantService);
                    }}>Check again</button>
                  </div>
                )}
                {canWebSerialInstall && <button className="btn" type="button" onClick={() => {
                  setConfirming(false);
                  setError('');
                  onSwitchToUsb?.();
                }}>Use preserving USB update instead</button>}
              </>
            ) : (
              <>
                <p>Studio read this card from the USB device selected in your browser. Confirm its ID before the one-time update.</p>
                <label>
                  <input type="checkbox" checked={usbConfirmed} onChange={event => setUsbConfirmed(event.target.checked)} />
                  <span>I confirm the selected USB card is Lightweaver card {card.id}.</span>
                </label>
                <button className="btn-lg" type="button" disabled={!usbConfirmed} onClick={start}>Start preserving update</button>
              </>
            )}
          </div>
        )}
        {phaseLabel && phase === 'sending' && release ? (
          <ProgressRail
            testId="preserving-update-progress"
            label={phaseLabel}
            value={release.imageBytes.byteLength > 0
              ? acknowledgedBytes / release.imageBytes.byteLength
              : null}
            caption={`${fmtSize(acknowledgedBytes)} of ${fmtSize(release.imageBytes.byteLength)} acknowledged by the card`}
          />
        ) : phaseLabel ? (
          <div className="install-release ready" role="status">
            <strong>{phaseLabel}</strong>
            {phase === 'reconnected' && <span> to Card {card.id} on firmware {targetLabel}</span>}
            {phase === 'kept-running' && <span>. The original USB transfer remains unverified.</span>}
          </div>
        ) : null}
        {!usbResultUnknown && resumeUsbAction}
        {usbCheckNote && <p role="status">{usbCheckNote}</p>}
        {mode === 'usb' && usbJoinedHost && phase !== 'reconnected' && (
          <div className="install-confirm-action">
            <p>USB confirmed this card joined Wi-Fi. Open its local page to verify the running update and continue.</p>
            <button className="btn-lg" type="button" onClick={() => {
              const opened = onReconnectCard?.(usbJoinedHost);
              if (!opened) setError('The card page could not open. Allow the popup, then open this same card again. The saved update can still be checked over USB.');
              else setError('');
            }}>Open card at {usbJoinedHost}</button>
            {discoveredUsbCard && !readPersistedCardIdentity()?.id && (
              discoveredUsbCardMatches ? (
                <button className="btn-lg" type="button" disabled={pairingBusy} onClick={async () => {
                  setPairingBusy(true);
                  const result = await pairDiscoveredCard(cardLink, { expectedCard: {
                    id: card.id, firmwareVersion: target.firmwareVersion,
                    buildId: target.buildId, buildNumber: target.buildNumber,
                    host: usbJoinedHost,
                  } });
                  setPairingBusy(false);
                  if (!result.ok) setError(result.message || 'Studio could not connect to this card. Open its page and try again.');
                  else setError('');
                }}>Connect this card</button>
              ) : <p role="alert">The card page answered with a different card or firmware build. Reconnect the USB card you selected before continuing.</p>
            )}
          </div>
        )}
        {continueDestination && (
          <button
            className="btn-lg"
            type="button"
            data-testid="preserving-update-continue"
            onClick={() => {
              clearCardReturnIntent();
              window.location.hash = continueDestination.hash;
            }}
          >
            {continueDestination.label}
          </button>
        )}
        {wifiTransferInterrupted ? (
          <div className="install-check-error" role="alert">
            <p>{interruptedWifiMessage}</p>
            <p>{card.recovering ? 'Reconnect this card, then retry the Wi-Fi update.' : 'Retrying starts a new Wi-Fi transfer.'}</p>
            {card.recovering && <button className="btn" type="button" onClick={() => {
              onReconnectCard?.(reconnectHost || readStoredCardHost() || 'lightweaver.local');
            }}>Reconnect card</button>}
          </div>
        ) : (error || (wifiCommitRejected && phase === 'idle')) && !usbResultUnknown && (
          <div className="install-check-error" role="alert">
            {error || 'The card could not finish installing the Wi-Fi update. Retrying starts a new transfer.'}
          </div>
        )}
        {wifiReadbackRequired && phase === 'idle' && error && <button className="btn" type="button" onClick={() => {
          setError('');
          setRecoveryBlocker('');
          setPhase('restarting');
        }}>Check running firmware</button>}
        {error && !wifiWritesBlocked && factoryUpdateReady && mode === 'wifi' && canWebSerialInstall && (
          <button className="btn" type="button" data-testid="preserving-update-usb-after-error" onClick={() => {
            setConfirming(false);
            setUsbConfirmed(false);
            setError('');
            onSwitchToUsb?.();
          }}>Use preserving USB update instead</button>
        )}
        {rollback && (
          <div className="install-check-error" role="alert">
            <strong>Update rolled back.</strong> The card restored Build {rollback.restoredBuildNumber || 'unknown'}. Reason: {rollback.reason}.
          </div>
        )}
        {onFactoryReset && !recoveryOnly && !wifiWritesBlocked && !usbCheckBusy && !networkCheckBusy && !confirming && ['idle', 'reconnected', 'rolled-back'].includes(phase) && (
          <button type="button" className="btn" onClick={onFactoryReset}>Factory reset and reinstall</button>
        )}
      </section>
    );
  }

  function AutomaticInstallScreen({ cardLink = {}, cardLifecycle = null, onFirmwareRecoveryState, onVerificationRegion, onConnectCard, onCommissioningComplete, onReturnToConnection, persistCurrentProjectToBrowser, embedded = false, updateIntent = false }) {
    const { serializeProject, flushProjectAutosave, markProjectPersisted, projectLifecycle } = useProject();
    const capabilities = detectInstallerCapabilities();
    const preservingFixture = import.meta.env.DEV ? window.__LW_PRESERVING_UPDATE_FIXTURE__ || null : null;
    const handoff = nextCardConnectionAction({ intent: 'blank-card', capabilities });
    const [releaseState, setReleaseState] = useState({ state: 'loading', release: null, error: '' });
    const [updateReleaseState, setUpdateReleaseState] = useState({ state: 'loading', release: null, error: '' });
    const [cardState, setCardState] = useState({ state: 'idle', hardware: null, error: '' });
    const [eraseConfirmed, setEraseConfirmed] = useState(false);
    const [factoryResetTarget, setFactoryResetTarget] = useState(null);
    const factoryReset = factoryResetTarget !== null;
    const [progress, setProgress] = useState(0);
    const [installState, setInstallState] = useState('idle');
    const [releaseAttempt, setReleaseAttempt] = useState(0);
    // These fields belong only to this mounted form, never the project/session.
    const [wifiSsid, setWifiSsid] = useState('');
    const [wifiPassword, setWifiPassword] = useState('');
    const [wifiPasswordVisible, setWifiPasswordVisible] = useState(false);
    const [wifiOpenNetwork, setWifiOpenNetwork] = useState(false);
    const [wifiStatus, setWifiStatus] = useState({ state: 'idle', message: '' });
    const [usbHelloNote, setUsbHelloNote] = useState('');
    // The card the USB hello just identified, kept so a card that is already on
    // Wi-Fi can offer "Change Wi-Fi over USB" without asking the cable again.
    const [usbHelloCard, setUsbHelloCard] = useState(null);
    const [wifiPageError, setWifiPageError] = useState('');
    const [wifiNetworks, setWifiNetworks] = useState([]);
    const [preservingUsbStationHost, setPreservingUsbStationHost] = useState('');
    const wifiSessionRef = useRef(null);
    const wifiInstallRef = useRef(null);
    const wifiBusyRef = useRef(false);
    const pendingSetupSaveRef = useRef(null);
    const savingSetupRef = useRef(false);
    const preservingUsbRuntimeVerifiedRef = useRef(false);
    const [preservingUsbRuntimeVerified, setPreservingUsbRuntimeVerified] = useState(false);
    // F40: an explicit "Update once over USB instead" choice from the
    // preserving panel wins over the wifi/usb resolution below, for as long
    // as this screen stays mounted. See `preservingMode` further down.
    const [preferUsbUpdate, setPreferUsbUpdate] = useState(false);
    const [selectedUsbUpdateCard, setSelectedUsbUpdateCard] = useState(null);
    const [resumeUsbBusy, setResumeUsbBusy] = useState(false);
    const resumeUsbBusyRef = useRef(false);
    const [commissioning, setCommissioning] = useState(readCardCommissioning);
    // Only a flow present at mount represents an interrupted install. A new
    // flow written by this mounted installer must retain its active USB UI.
    const [interruptedInstallFlowId] = useState(() => {
      const flow = readCardCommissioning();
      return flow?.source === 'web-serial' && flow.stage === 'install-safely' ? flow.flowId : '';
    });
    const [selectedStage, setSelectedStage] = useState(() => {
      // A Card Home update click selects the release step without changing a
      // saved commissioning flow. Ordinary visits still resume that flow.
      if (updateIntent) return 'install-safely';
      const stage = readCardCommissioning()?.stage;
      return interruptedInstallFlowId || stage === 'set-up-card' || stage === 'check-lights' ? stage : 'connect-card';
    });
    // `selectedStage` was read from the stored flow ONCE, at mount, and then
    // never again — a second store of the flow's own stage, reconciled never.
    // Declining the light check ("No, restore working setup") rolls the flow
    // back to `set-up-card`, but the shell kept showing `check-lights`, so the
    // owner was left standing on the step they had just refused, with a stale
    // restore-lease error as the only feedback and no way back to the restore.
    // The flow already announces every write; the shell just was not listening.
    const observedFlowStageRef = useRef(readCardCommissioning()?.stage || '');
    useEffect(() => {
      const follow = () => {
        const stage = readCardCommissioning()?.stage || '';
        if (stage === observedFlowStageRef.current) return;
        observedFlowStageRef.current = stage;
        // A deliberate stage selection still wins for as long as the flow
        // stays put; this only moves the view when the FLOW moved.
        if (stage === 'set-up-card' || stage === 'check-lights') setSelectedStage(stage);
      };
      window.addEventListener(CARD_COMMISSIONING_CHANGED_EVENT, follow);
      return () => window.removeEventListener(CARD_COMMISSIONING_CHANGED_EVENT, follow);
    }, []);
    // Reading the version stored on the card is a slow serial scan that runs
    // after the card is already found, so the connect step never waits on it.
    // `bytesRead`/`totalBytes` ride along so the rail can print the real
    // figure under the percentage. Studio only ever shows a number it was
    // given: before the first progress callback there is no size, and the
    // rail says so by sweeping rather than by claiming 0%.
    const [usbFirmwareRead, setUsbFirmwareRead] = useState({ state: 'idle', progress: 0, bytesRead: 0, totalBytes: 0 });
    const [usbInspectionReleasedForSetup, setUsbInspectionReleasedForSetup] = useState(false);
    // What the card is running NOW, so the screen can say which direction this
    // install moves it. A live link is the best account; a remembered identity
    // is used only when it belongs to the card actually plugged in.
    const installedFirmware = useMemo(() => {
      const saved = readFirmwareUpdateSession();
      if (saved?.mode === 'usb' && ['sending', 'verification-unknown'].includes(saved.phase)) return null;
      // A signed image found in app0 is not proof the card booted from app0.
      // Do not turn that observation, or an old remembered label, into a
      // current-firmware claim unless a fresh exact network link says so.
      if (cardState.state === 'ready' && cardState.hardware?.source === 'usb-app0-image'
        && !(isCardLinkConnected(cardLink) && cardLink?.card?.id === cardState.hardware.cardId)) return null;
      return resolveInstalledFirmware({
        linkedCard: cardLink?.card,
        rememberedCard: readPersistedCardIdentity(),
        hardware: cardState.hardware,
      });
    }, [cardLink, cardState.hardware, cardState.state]);
    const updatePlan = useMemo(() => describeFirmwareUpdate({
      installed: installedFirmware,
      available: releaseState.state === 'ready' ? releaseState.release.manifest : null,
    }), [installedFirmware, releaseState]);
    // The footer lives in the shell. Tell it the same identity this panel
    // already printed, including through the USB write — inspection is cleared
    // when flashing starts, but the card on the desk has not become unknown.
    useEffect(() => {
      // A fresh exact runtime hello outranks the older ROM image inspected
      // before the update. Keep that USB proof visible while this screen owns
      // the session; it does not make the Wi-Fi transport connected.
      if (preservingUsbRuntimeVerified) return;
      if (cardState.state === 'ready') reportInstallFirmwareEvidence(installedFirmware);
      else clearInstallFirmwareEvidence({ preserveVerification: true });
    }, [cardState.state, installedFirmware, preservingUsbRuntimeVerified]);
    useEffect(() => () => clearInstallFirmwareEvidence({ preserveVerification: true }), []);
    const updateReadiness = preservingFixture?.readiness || cardLink?.readiness || null;
    const connectedCardCandidate = preservingFixture?.card || cardLink?.card || null;
    // A card already running the published release has nothing to update TO.
    // Keep it on the preserving card-software panel and hide the Wi-Fi update
    // action; dropping this card from connectedUpdateCard below exposes the
    // destructive factory installer as soon as the signed manifest resolves.
    const verifiedUpdateRelease = updateReleaseState.state === 'ready' ? updateReleaseState.release : null;
    const publishedManifest = verifiedUpdateRelease?.manifest;
    const alreadyOnPublishedFirmware = Boolean(
      publishedManifest?.buildId
      && String(updateReadiness?.buildId || '').trim() === String(publishedManifest.buildId).trim(),
    );
    // F34/F35 (Adrian, 2026-09-09, Studio build 1777, card lw-b0fe81f61b44
    // firmware 1548): the identity row and the footer chip both read
    // Connected, with an exact "1548 → 1759" build diff — a genuine, reached
    // card that advertises `capabilities.firmwareUpdate.network: true` — and
    // pressing "Update card" still opened on "Studio can't reach the
    // Lightweaver card it remembers" stacked above the destructive USB
    // eraser, never the preserving Wi-Fi panel.
    //
    // Root cause: `cardSupportsNetworkFirmwareUpdate` (firmwareUpdatePlan.js)
    // additionally requires `readiness.firmwareUpdateReady !== false` — a
    // LIVE bit meaning "a write is safe to start this instant" (firmware:
    // LightweaverProvisioningPolicy.h `firmwareUpdateReady`, gated on
    // `storageReadable`), not "can this card ever be offered the door". The
    // real card answers this bit false while otherwise `runtimePhase:
    // 'ready'`, `commandReady: true`, `knownGoodProject: true` and fully
    // commissioned (verified live via `curl` against 192.168.18.70, both
    // before and after this fix — the bit is genuinely false on this
    // hardware, not stale bridge-relayed data). Gating the WHOLE preserving
    // door on that transient bit silently dropped a reachable, connected,
    // capable card into the one-time destructive reinstall instead — and
    // because `preservingMode` below never resolved, the "awaiting
    // remembered card" timer (further down) eventually timed out and
    // printed a false "can't reach" over a card the footer, at the very same
    // instant, correctly called Connected.
    //
    // The fix: the door is capability-and-connection gated, not
    // readiness-gated. "This card CAN take a network update, and Studio is
    // genuinely connected to it" is the durable fact that decides which
    // panel renders; PreservingUpdatePanel already has its own path for "not
    // authorized to write yet" (secure software authorization or a preserving
    // USB exit), so a card that is capable but not immediately ready still
    // lands on the correct door instead of never seeing it at all.
    const cardAdvertisesNetworkUpdate = Boolean(
      updateReadiness?.capabilities?.firmwareUpdate?.version === 1
      && updateReadiness.capabilities.firmwareUpdate.network === true,
    );
    const cardLinkIsConnected = Boolean(preservingFixture) || isCardLinkConnected(cardLink);
    const bridge = cardLink?.state === 'connected-bridge' ? getCardBridgeState() : null;
    const factoryUpdateReady = factoryCardReadyForNetworkFirmwareUpdate(cardLink, {
      bridgePageOpen: Boolean(bridge?.open),
      bridge,
    });
    const connectedUpdateCard = cardAdvertisesNetworkUpdate && (cardLinkIsConnected || factoryUpdateReady)
      && connectedCardCandidate
      ? { ...connectedCardCandidate, bootId: updateReadiness.bootId, projectHead: updateReadiness.projectHead }
      : null;
    const usbUpdateCard = (cardState.state === 'ready' || cardState.state === 'reconnecting')
      && cardState.hardware?.source === 'usb-flash'
      ? normalizeFirmwareUpdateCard({ ...cardState.hardware, ...installedFirmware })
      : null;
    // Keep the exact recovery identity for this screen mount. A successful
    // reconnect clears the redacted browser session immediately, but the
    // completed panel must stay mounted long enough to report the correlated
    // card and firmware instead of falling back to the destructive installer.
    const wifiUpdateActive = Boolean(useSyncExternalStore(subscribeWifiUpdate, wifiUpdateSnapshot));
    const [lastRecoverySession, setRecoverySession] = useState(readFirmwareUpdateSession);
    const rememberFirmwareSession = useCallback(session => { if (session) setRecoverySession(session); }, []);
    useEffect(() => subscribeToUsbFirmwareRecovery(() => setRecoverySession(readFirmwareUpdateSession())), []);
    const savedRecoverySession = readFirmwareUpdateSession();
    const recoverySession = savedRecoverySession || lastRecoverySession;
    const readbackIdentity = needsWifiFirmwareReadback(recoverySession) ? recoverySession : null;
    const { targetBuildId, targetBuildNumber, targetFirmwareVersion } = readbackIdentity || {};
    const wifiReadbackTarget = useMemo(() => targetBuildId ? {
      buildId: targetBuildId, buildNumber: targetBuildNumber, firmwareVersion: targetFirmwareVersion,
    } : null, [targetBuildId, targetBuildNumber, targetFirmwareVersion]);
    const wifiReadbackPending = needsWifiFirmwareReadback(savedRecoverySession) || (!wifiUpdateActive
      && isFullyAcknowledgedLegacyWifiTransfer(savedRecoverySession, verifiedUpdateRelease, savedRecoverySession?.cardId));
    const publishedRecoveryMatches = recoverySession && publishedManifest
      && recoverySession.targetBuildId === publishedManifest.buildId
      && recoverySession.targetFirmwareVersion === publishedManifest.firmwareVersion
      && recoverySession.targetBuildNumber === publishedManifest.buildNumber
      && (!recoverySession.usbRecoveryId || recoverySession.ticketSha256 === verifiedUpdateRelease.ticketSha256);
    const recoveryOnly = Boolean(recoverySession?.usbRecoveryId && !publishedRecoveryMatches);
    const recoveryCard = recoverySession && (recoveryOnly || publishedRecoveryMatches || wifiReadbackTarget)
      ? normalizeFirmwareUpdateCard({
          cardId: recoverySession.cardId,
          firmwareVersion: recoverySession.targetFirmwareVersion,
          buildId: recoverySession.targetBuildId,
          buildNumber: recoverySession.targetBuildNumber,
          bootId: recoverySession.previousBootId,
          projectHead: recoverySession.expectedProjectHead,
          projectFingerprint: recoverySession.expectedProjectFingerprint,
          recovering: true,
        })
      : null;
    const uncertainUsbRecovery = recoveryCard && recoverySession.mode === 'usb'
      && (recoveryOnly || ['sending', 'verification-unknown'].includes(recoverySession.phase));
    const preservingMode = wifiReadbackPending ? 'wifi' : factoryReset ? '' : preservingFixture?.mode
      || (uncertainUsbRecovery ? 'usb'
        : preferUsbUpdate && (connectedUpdateCard || usbUpdateCard || selectedUsbUpdateCard) ? 'usb'
        : connectedUpdateCard ? 'wifi'
          : usbUpdateCard && updateReleaseState.state === 'ready' ? 'usb'
            : recoveryCard ? (recoverySession.mode === 'usb' ? 'usb' : 'wifi') : '');
    const preservingCard = (recoverySession?.mode === 'usb'
      || (wifiReadbackPending && connectedUpdateCard?.id !== recoverySession?.cardId) ? recoveryCard : null)
      || connectedUpdateCard || usbUpdateCard || selectedUsbUpdateCard
      || (preservingFixture?.mode === 'usb' ? preservingFixture.card : null)
      || recoveryCard;
    // A browser that remembers a configured card it has actually reached
    // before must not headline the destructive factory installer while the
    // card link is still settling — "Find connected card" over the erase
    // sentence used to be the FIRST thing shown a few seconds after a power
    // cycle, while the link was still reconnecting and about to resolve into
    // the correct preserving update. Bound the wait by the same connect
    // timeout the link itself uses (CARD_LINK_CONNECT_TIMEOUT_MS).
    //
    // Gated on a remembered HOST, not merely a remembered identity: an
    // identity paired only over USB (or seeded without ever reaching a card
    // over Wi-Fi) has no address to settle against, so there is nothing
    // worth a holding screen for — it keeps today's factory-first screen
    // immediately, unaffected.
    const rememberedCardIdentity = useMemo(() => readPersistedCardIdentity(), []);
    const rememberedCardHostKnown = useMemo(() => {
      try {
        return typeof window !== 'undefined' && Boolean(window.localStorage.getItem(CARD_HOST_STORAGE_KEY));
      } catch {
        return false;
      }
    }, []);
    const [checkRetryToken, setCheckRetryToken] = useState(0);
    const [rememberedCardLinkTimedOut, setRememberedCardLinkTimedOut] = useState(false);
    useEffect(() => {
      if (!rememberedCardIdentity || !rememberedCardHostKnown || preservingFixture) return undefined;
      setRememberedCardLinkTimedOut(false);
      const timer = setTimeout(() => setRememberedCardLinkTimedOut(true), CARD_LINK_CONNECT_TIMEOUT_MS);
      return () => clearTimeout(timer);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [checkRetryToken, Boolean(rememberedCardIdentity)]);
    // F35: a card the link Studio holds already calls Connected must never
    // be reported unreachable on this screen, whatever `preservingMode`
    // resolved to (a connected card that genuinely lacks the network-update
    // capability still falls through to the USB installer below — correctly
    // — but silently, not behind a false "can't reach" banner). Read the
    // same connectedness the footer chip reads (`isCardLinkConnected`), not
    // a fresh guess, so this screen can never disagree with the identity row
    // sitting right above it.
    const awaitingRememberedCardLink = !factoryReset && Boolean(rememberedCardIdentity) && rememberedCardHostKnown
      && !preservingMode && !cardLinkIsConnected && !rememberedCardLinkTimedOut;
    const rememberedCardLinkUnreachable = !factoryReset && Boolean(rememberedCardIdentity) && rememberedCardHostKnown
      && !preservingMode && !cardLinkIsConnected && rememberedCardLinkTimedOut;
    const loaderRef = useRef(null);
    const transportRef = useRef(null);
    const inspectionRef = useRef(null);
    const mountedRef = useRef(true);
    const findingRef = useRef(false);
    const installingRef = useRef(false);
    const firmwareReadRef = useRef({ token: 0, done: Promise.resolve() });
    const inspectionInvalidRef = useRef(false);
    const inspectionReleaseRef = useRef(null);
    const browserAssociationRef = useRef(null);
    const usbInspectionReady = cardState.state === 'ready'
      && cardState.hardware?.source === 'usb-flash'
      && cardState.hardware.cardId === preservingCard?.id
      && Boolean(loaderRef.current && transportRef.current)
      && !inspectionInvalidRef.current;
    const InstallHeading = embedded ? 'h2' : 'h1';

    useEffect(() => {
      if (cardState.state !== 'error') return undefined;
      publishNotice({
        key: 'automatic-install-card-error',
        tone: 'error',
        title: cardState.error,
        source: 'automatic-install-card',
      });
      return () => dismissNoticeKey('automatic-install-card-error');
    }, [cardState.state, cardState.error]);

    // A read and a write cannot share the USB line, so every path that takes
    // the card back — installing, or letting the card go — waits for an
    // in-flight version read to stop first. It stops between chunks; a silent
    // flash packet may take the scanner's bounded five-second timeout.
    const stopFirmwareRead = async () => {
      firmwareReadRef.current.token += 1;
      try { await firmwareReadRef.current.done; } catch { /* the read never rejects fatally */ }
    };

    const startFirmwareRead = (loader, hardware) => {
      if (!espCanReportFirmwareIdentity(hardware)) {
        setUsbFirmwareRead({ state: 'unavailable', progress: 0, bytesRead: 0, totalBytes: 0 });
        return;
      }
      const token = firmwareReadRef.current.token + 1;
      firmwareReadRef.current.token = token;
      const live = () => firmwareReadRef.current.token === token && mountedRef.current;
      const invalidate = () => {
        if (loaderRef.current !== loader) return;
        inspectionInvalidRef.current = true;
        if (mountedRef.current && !findingRef.current && !installingRef.current) {
          setCardState({ state: 'error', hardware: null,
            error: 'USB firmware inspection stopped after a read error. Select this exact USB card again before installing or updating. Nothing was written.' });
        }
      };
      const releaseFailedRead = () => {
        // onReadFailure runs before this read promise settles. Releasing here
        // would wait for its own promise; a later task safely closes the port.
        setTimeout(() => {
          if (inspectionInvalidRef.current && loaderRef.current === loader) {
            void releaseHeldInspection({ clearRegistry: true, preserveState: true, invalidate: true });
          }
        }, 0);
      };
      setUsbFirmwareRead({ state: 'reading', progress: 0, bytesRead: 0, totalBytes: 0 });
      firmwareReadRef.current.done = readConnectedEspFirmwareIdentity(loader, hardware, {
        verifiedRelease: updateReleaseState.state === 'ready' ? updateReleaseState.release : null,
        shouldStop: () => !live() || installingRef.current,
        onReadFailure: invalidate,
        onProgress: ({ bytesRead, totalBytes }) => {
          if (live()) {
            setUsbFirmwareRead({
              state: 'reading',
              progress: totalBytes > 0 ? bytesRead / totalBytes : 0,
              bytesRead: Number(bytesRead) || 0,
              totalBytes: Number(totalBytes) || 0,
            });
          }
        },
      }).then(identity => {
        if (inspectionInvalidRef.current && loaderRef.current === loader) {
          setUsbFirmwareRead({ state: 'unavailable', progress: 0, bytesRead: 0, totalBytes: 0 });
          releaseFailedRead();
          return;
        }
        if (!live()) return;
        if (!identity) {
          setUsbFirmwareRead({ state: 'unavailable', progress: 0, bytesRead: 0, totalBytes: 0 });
          return;
        }
        if (identity.source === 'usb-app0-image') {
          setCardState(previous => (previous.hardware?.cardId === hardware.cardId
            ? { ...previous, hardware: { ...previous.hardware, source: identity.source } }
            : previous));
          setUsbFirmwareRead({ state: 'unproven', progress: 1, bytesRead: 0, totalBytes: 0 });
          return;
        }
        setCardState(previous => (previous.hardware?.cardId === hardware.cardId
          ? { ...previous, hardware: { ...previous.hardware, ...identity } }
          : previous));
        setUsbFirmwareRead(previous => ({
          state: 'done',
          progress: 1,
          bytesRead: previous.totalBytes || previous.bytesRead,
          totalBytes: previous.totalBytes,
        }));
      }).catch(() => {
        invalidate();
        if (loaderRef.current === loader) releaseFailedRead();
      });
    };

    const releaseHeldInspection = async ({ clearRegistry = false, preserveState = false, invalidate = false } = {}) => {
      if (inspectionReleaseRef.current) return inspectionReleaseRef.current;
      if (installingRef.current) return false;
      const task = (async () => {
        const token = inspectionRef.current;
        if (clearRegistry && token) clearActiveUsbInspection(token);
        await stopFirmwareRead();
        const loader = loaderRef.current;
        const transport = transportRef.current;
        const released = await releaseInspectedConnection(loader, transport);
        if (!released && !invalidate) return false;
        if (inspectionRef.current === token) inspectionRef.current = null;
        if (loaderRef.current === loader) loaderRef.current = null;
        if (transportRef.current === transport) transportRef.current = null;
        if (mountedRef.current && !preserveState) setCardState({ state: 'idle', hardware: null, error: '' });
        return released;
      })();
      inspectionReleaseRef.current = task;
      try { return await task; }
      finally { if (inspectionReleaseRef.current === task) inspectionReleaseRef.current = null; }
    };

    const persistProject = async () => {
      const project = serializeProject();
      if (flushProjectAutosave() !== true) {
        throw new Error('Studio could not create a browser recovery copy before installing.');
      }
      const result = persistCurrentProjectToBrowser
        ? await persistCurrentProjectToBrowser(project)
        : await saveCurrentProjectToLibraryGuarded(project, browserAssociationRef.current
          ? { expectedAssociationSnapshot: browserAssociationRef.current }
          : {});
      if (!result?.ok) {
        const error = new Error(result?.reason === 'browser-conflict'
          ? 'Another tab saved a newer browser copy. Reopen that copy before installing.'
          : 'Studio could not safely save this project in the browser.');
        error.reason = result?.reason;
        throw error;
      }
      browserAssociationRef.current = result.associationSnapshot;
      markProjectPersisted('browser');
      return result.record;
    };

    useEffect(() => {
      if (!capabilities.canWebSerialInstall) return undefined;
      let active = true;
      setReleaseState({ state: 'loading', release: null, error: '' });
      loadProductionFirmwareRelease()
        .then((release) => {
          validateProductionInstallRelease(release);
          if (active) setReleaseState({ state: 'ready', release, error: '' });
        })
        .catch((error) => {
          if (active) setReleaseState({ state: 'error', release: null, error: error?.message || String(error) });
        });
      return () => { active = false; };
    }, [capabilities.canWebSerialInstall, releaseAttempt]);

    useEffect(() => {
      let active = true;
      setUpdateReleaseState({ state: 'loading', release: null, error: '' });
      const testLoader = import.meta.env.DEV && window.__LW_LOAD_UPDATE_RELEASE_FOR_TEST__;
      const loading = testLoader ? testLoader() : loadVerifiedFirmwareUpdateRelease();
      Promise.resolve(loading)
        .then(release => { if (active) setUpdateReleaseState({ state: 'ready', release, error: '' }); })
        .catch(error => { if (active) setUpdateReleaseState({ state: 'error', release: null, error: error?.message || String(error) }); });
      return () => { active = false; };
    }, [releaseAttempt]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        void wifiSessionRef.current?.close();
        if (!installingRef.current) void releaseHeldInspection({ clearRegistry: true });
      };
    }, []);

    useEffect(() => {
      // 'observing' still holds the card's USB port open to read its boot log,
      // so it is as unsafe to navigate away from as the write itself.
      if (installState !== 'installing' && installState !== 'observing') return undefined;
      const preventUnload = (event) => {
        event.preventDefault();
        event.returnValue = '';
      };
      window.addEventListener('beforeunload', preventUnload);
      window.dispatchEvent(new CustomEvent('lw-install-active', { detail: { active: true } }));
      return () => {
        window.removeEventListener('beforeunload', preventUnload);
        window.dispatchEvent(new CustomEvent('lw-install-active', { detail: { active: false } }));
      };
    }, [installState]);

    // The Connection Center hands over the card its USB hello identified when the
    // owner chose "Change Wi-Fi over USB" there. Take it once and run the same
    // flow as the entry below, without asking the cable again.
    const changeWifiHandoffRef = useRef(null);
    const [handoffRun, setHandoffRun] = useState(false);
    useEffect(() => {
      const handoff = takeUsbWifiChange();
      if (handoff) { setUsbHelloCard(handoff); setHandoffRun(true); }
    }, []);
    useEffect(() => {
      if (!handoffRun || !usbHelloCard || !changeWifiHandoffRef.current) return;
      setHandoffRun(false);
      void changeWifiHandoffRef.current();
    }, [handoffRun, usbHelloCard]);

    const launchBridge = operation => launchBridgeOperation(operation, {
      persistProject: async () => {
        await persistProject();
      },
      navigate: url => {
        const testNavigate = window.__LW_BRIDGE_NAVIGATE_FOR_TEST__;
        if (typeof testNavigate === 'function') testNavigate(url);
        else window.location.assign(url);
      },
    });

    if (!capabilities.canWebSerialInstall && !preservingFixture && preservingMode !== 'wifi' && !uncertainUsbRecovery) {
      return <UnsupportedInstall action={handoff} onLaunchBridge={launchBridge} embedded={embedded} />;
    }

    // Opens the existing USB Wi-Fi setup for the card a hello identified, with
    // the hello identity as the exact card to verify. Nothing about the project
    // is sent: only the Wi-Fi keys change, and the card keeps the previous
    // network if the new one never joins. Returns true when setup started.
    const beginUsbWifiSetupFromHello = async (hello, port, note) => {
      const expected = { cardId: hello.cardId, firmwareVersion: hello.firmwareVersion,
        buildId: hello.buildId, buildNumber: hello.buildNumber };
      let session = null;
      try { session = await openUsbWifiSession({ port, expected, helloReadyTimeoutMs: 6_000 }); }
      catch { session = null; }
      if (!session) return false;
      try {
        const record = await persistProject();
        const started = beginCardCommissioning({
          source: 'web-serial', operation: 'inspect-card', projectRecord: record,
          projectRevision: projectLifecycle.editedRevision,
          projectGeneration: projectLifecycle.generation,
          installTarget: { id: expected.cardId, firmwareVersion: expected.firmwareVersion,
            buildId: expected.buildId, buildNumber: expected.buildNumber },
        });
        if (!await writeCardCommissioning(started)) {
          throw new Error('Studio could not save the card setup recovery step. Nothing was sent over USB.');
        }
        setUsbHelloNote(note.join(' '));
        setUsbHelloCard(null);
        setCardState({ state: 'ready', hardware: { cardId: hello.cardId, ...session.identity, source: 'usb-runtime' }, error: '' });
        setUsbFirmwareRead({ state: 'done', progress: 1, bytesRead: 0, totalBytes: 0 });
        setUsbInspectionReleasedForSetup(true);
        wifiInstallRef.current = { kind: 'existing-current', flow: started, port, expected };
        wifiSessionRef.current = session;
        setCommissioning(started);
        setWifiStatus({ state: 'ready', message: usbWifiSetupMessage(hello) });
        setInstallState('wifi-setup');
        return true;
      } catch (error) {
        await session.close();
        throw error;
      }
    };

    const changeWifiOverUsb = async () => {
      const held = usbHelloCard;
      if (!held || findingRef.current || installingRef.current) return;
      findingRef.current = true;
      setCardState({ state: 'finding', hardware: null, error: '' });
      try {
        const started = await beginUsbWifiSetupFromHello(held.hello, held.port, [describeUsbHello(held.hello)]);
        if (!started) {
          setUsbHelloNote(`${describeUsbHello(held.hello)} USB Wi-Fi setup could not start. Keep the cable connected and try again.`);
          setCardState({ state: 'idle', hardware: null, error: '' });
        }
      } catch (error) {
        setCardState({ state: 'error', hardware: null, error: error?.message || String(error) });
      } finally {
        findingRef.current = false;
      }
    };

    changeWifiHandoffRef.current = changeWifiOverUsb;

    const findCard = async () => {
      if (findingRef.current || installingRef.current) return;
      findingRef.current = true;
      setPreservingUsbStationHost('');
      setCardState({ state: 'finding', hardware: null, error: '' });
      setUsbFirmwareRead({ state: 'idle', progress: 0, bytesRead: 0, totalBytes: 0 });
      setEraseConfirmed(false);
      try {
        await stopFirmwareRead();
        if (inspectionReleaseRef.current) await inspectionReleaseRef.current;
        if (inspectionInvalidRef.current && loaderRef.current) {
          await releaseHeldInspection({ clearRegistry: true, preserveState: true, invalidate: true });
        }
        const previous = transportRef.current
          ? { loader: loaderRef.current, transport: transportRef.current }
          : null;
        if (inspectionRef.current) clearActiveUsbInspection(inspectionRef.current);
        inspectionRef.current = null;
        loaderRef.current = null;
        transportRef.current = null;
        const testFindCard = import.meta.env.DEV && typeof window.__LW_FIND_INSTALL_CARD_FOR_TEST__ === 'function'
          ? window.__LW_FIND_INSTALL_CARD_FOR_TEST__
          : null;
        // A running card answers a USB hello in about a second, so ask first.
        // A blank board or one in the bootloader stays silent and the slower
        // flash-read inspection below runs exactly as before.
        let helloPort = null;
        setUsbHelloNote('');
        setUsbHelloCard(null);
        if (!testFindCard && !factoryReset && !uncertainUsbRecovery && !preservingMode
          && !readPersistedCardIdentity()?.id && navigator.serial?.requestPort) {
          helloPort = await selectEspSerialPort();
          const hello = await helloUsbCard({ port: helloPort });
          if (hello && mountedRef.current) {
            const releaseBuild = releaseState.state === 'ready' ? releaseState.release.manifest.buildNumber : null;
            const note = [describeUsbHello(hello, releaseBuild)];
            const next = usbHelloNextStep(hello);
            if (next === 'connect-wifi') {
              const joined = await connectHelloCardOverWifi(hello);
              if (!joined.ok && joined.message) note.push(joined.message);
              setUsbHelloNote(note.join(' '));
              setUsbHelloCard(canChangeWifiOverUsb(hello) ? { hello, port: helloPort } : null);
              setCardState({ state: 'idle', hardware: null, error: '' });
              return;
            }
            if (next === 'usb-wifi-setup') {
              if (await beginUsbWifiSetupFromHello(hello, helloPort, note)) return;
              note.push('USB Wi-Fi setup could not start. Keep the cable connected and try again.');
            }
            if (next === 'join-card-network') {
              note.push(`Join ${setupNetworkLabelForCardId(hello.cardId)} to set it up.`);
            }
            setUsbHelloNote(note.join(' '));
            setUsbHelloCard(canChangeWifiOverUsb(hello) ? { hello, port: helloPort } : null);
            setCardState({ state: 'idle', hardware: null, error: '' });
            return;
          }
        }
        const found = testFindCard
          ? await testFindCard()
          : await replaceInstallConnection({
          previous,
          connect: () => connectESP(helloPort ? { port: helloPort } : {}),
          verify: async candidate => {
            const inspected = await inspectConnectedESP(candidate.loader, candidate.chip);
            return { ...inspected, ...validateInstallHardware(inspected) };
          },
          disconnect: candidate => releaseInspectedConnection(candidate?.loader, candidate?.transport),
          });
        let { connection, hardware } = found;
        if (!mountedRef.current) {
          await releaseInspectedConnection(connection.loader, connection.transport);
          return;
        }
        const expectedInspectionCard = factoryReset ? factoryResetTarget : uncertainUsbRecovery ? recoveryCard.id : '';
        if (expectedInspectionCard && hardware.cardId !== expectedInspectionCard) {
          await releaseInspectedConnection(connection.loader, connection.transport);
          throw new Error(factoryReset
            ? `A different card answered over USB. Factory reset was opened for ${expectedInspectionCard}. Nothing was erased.`
            : `A different card answered over USB. The pending transfer belongs to ${expectedInspectionCard}.`);
        }
        recordUsbHardwareEvidence(hardware);
        if (!factoryReset && uncertainUsbRecovery) {
          // Recovery needs the running application. Holding ROM for a flash
          // scan would turn off Wi-Fi and block both verification actions.
          if (!await releaseInspectedConnection(connection.loader, connection.transport)) {
            throw new Error('Studio could not release this card after USB inspection. Close other serial tools and try again.');
          }
          if (!mountedRef.current) return;
          requireFreshRuntimeAfterUsbInspection(hardware.cardId);
          setCardState({ state: 'ready', hardware, error: '' });
          setUsbFirmwareRead({ state: 'identity-only', progress: 1, bytesRead: 0, totalBytes: 0 });
          setSelectedStage(previous => previous === 'connect-card' ? 'install-safely' : previous);
          return;
        }
        // ROM proves the card's MAC, but a long app0 flash scan cannot prove
        // which app actually booted. Ask the running app for its exact signed
        // identity before starting that scan. A failed/mismatched hello never
        // authorizes Wi-Fi mutation or a current-firmware claim.
        // An explicit preserving USB choice must retain the inspected loader
        // and let the owner start that update. The current-build runtime hello
        // below is an install-only shortcut: it starts commissioning and
        // redirects a configured card to Wi-Fi setup without writing firmware.
        if (!factoryReset && preservingMode !== 'usb' && (!testFindCard || found.probeCurrentRuntime === true)
          && connection.transport?.device && releaseState.state === 'ready') {
          const port = connection.transport.device;
          if (!await releaseInspectedConnection(connection.loader, connection.transport)) {
            throw new Error('USB inspection could not release this card. Close and reopen Studio, then retry Find connected card. Nothing was written.');
          }
          const manifest = releaseState.release.manifest;
          const expected = { cardId: hardware.cardId, firmwareVersion: manifest.firmwareVersion,
            buildId: manifest.buildId, buildNumber: manifest.buildNumber };
          let runtimeSession = null;
          try {
            runtimeSession = await openUsbWifiSession({ port, expected, helloReadyTimeoutMs: 6_000 });
          } catch {
            // Blank and older cards may not speak this app protocol. Re-enter
            // ROM on the same granted port, then retain the existing installer.
            connection = await connectESP({ port });
            const reinspected = await inspectConnectedESP(connection.loader, connection.chip);
            hardware = { ...reinspected, ...validateInstallHardware(reinspected) };
            if (hardware.cardId !== expected.cardId) {
              await releaseInspectedConnection(connection.loader, connection.transport);
              throw new Error('USB reconnected to a different card. No firmware or Wi-Fi details were written.');
            }
          }
          if (runtimeSession) {
            try {
              const record = await persistProject();
              const started = beginCardCommissioning({
                source: 'web-serial', operation: 'inspect-card', projectRecord: record,
                projectRevision: projectLifecycle.editedRevision,
                projectGeneration: projectLifecycle.generation,
                installTarget: { id: expected.cardId, firmwareVersion: expected.firmwareVersion,
                  buildId: expected.buildId, buildNumber: expected.buildNumber },
              });
              if (!await writeCardCommissioning(started)) {
                throw new Error('Studio could not save the card setup recovery step. Nothing was sent over USB.');
              }
              const running = { ...hardware, ...runtimeSession.identity, source: 'usb-runtime' };
              setCardState({ state: 'ready', hardware: running, error: '' });
              setUsbFirmwareRead({ state: 'done', progress: 1, bytesRead: 0, totalBytes: 0 });
              setUsbInspectionReleasedForSetup(true);
              const stationIp = runtimeSession.identity.stationIp || runtimeSession.identity.handoffStationIp;
              if ((runtimeSession.identity.freshInstallEligible || runtimeSession.identity.usbWifiChange) && !stationIp) {
                wifiInstallRef.current = { kind: 'existing-current', flow: started, port, expected };
                wifiSessionRef.current = runtimeSession;
                setCommissioning(started);
                setWifiStatus({ state: 'ready', message: runtimeSession.identity.freshInstallEligible ? 'This exact card is already running the official firmware. Choose a network or enter its name.' : usbWifiSetupMessage(runtimeSession.identity) });
                setInstallState('wifi-setup');
              } else {
                await runtimeSession.close();
                const completed = completeCardInstall(started, {
                  operation: 'inspect-card', cardId: expected.cardId,
                  firmwareVersion: expected.firmwareVersion, buildId: expected.buildId,
                  postFlashNetwork: stationIp ? { state: 'station', stationIp } : { state: 'inconclusive' },
                });
                if (!await writeCardCommissioning(completed)) {
                  throw new Error('Studio could not save this card’s setup step. No Wi-Fi details were changed.');
                }
                setCommissioning(completed);
                setSelectedStage('set-up-card');
                setInstallState('complete');
                if (stationIp) void onConnectCard?.(stationIp);
              }
              return;
            } catch (error) {
              await runtimeSession.close();
              throw error;
            }
          }
        }
        loaderRef.current = connection.loader;
        transportRef.current = connection.transport;
        inspectionInvalidRef.current = false;
        inspectionRef.current = registerActiveUsbInspection({
          cardId: hardware.cardId,
          release: () => releaseHeldInspection(),
        });
        setCardState({ state: 'ready', hardware, error: '' });
        setSelectedStage(previous => previous === 'connect-card' ? 'install-safely' : previous);
        startFirmwareRead(connection.loader, hardware);
      } catch (error) {
        if (inspectionRef.current) clearActiveUsbInspection(inspectionRef.current);
        inspectionRef.current = null;
        loaderRef.current = null;
        transportRef.current = null;
        setCardState({ state: 'error', hardware: null, error: error?.message || String(error) });
      } finally {
        findingRef.current = false;
      }
    };

    const completeWifiSetup = async (postFlashNetwork) => {
      const context = wifiInstallRef.current;
      if (!context) return;
      await wifiSessionRef.current?.close();
      wifiSessionRef.current = null;
      setWifiPassword('');
      setWifiPasswordVisible(false);
      setWifiSsid('');
      setWifiNetworks([]);
      if (context.kind === 'preserving-update') {
        wifiInstallRef.current = null;
        if (!mountedRef.current) return;
        if (postFlashNetwork.state === 'station' && postFlashNetwork.stationIp) {
          setPreservingUsbStationHost(postFlashNetwork.stationIp);
        }
        setInstallState('complete');
        return;
      }
      // USB has already proved that this exact card joined Wi-Fi. If browser
      // storage fails now, retain only that verified result on this screen so
      // retry saves progress without sending credentials or flashing again.
      pendingSetupSaveRef.current = { context, postFlashNetwork };
      const authoritative = readCardCommissioning({ flowId: context.flow.flowId }) || context.flow;
      const completed = completeCardInstall(authoritative, {
        operation: context.flow.operation, cardId: context.expected.cardId,
        firmwareVersion: context.expected.firmwareVersion, buildId: context.expected.buildId,
        postFlashNetwork,
      });
      try {
        if (!await writeCardCommissioning(completed)) throw new Error('browser storage unavailable');
      } catch {
        if (mountedRef.current && wifiInstallRef.current === context) {
          setWifiStatus({ state: 'save-pending', message: `This exact card joined Wi-Fi at ${postFlashNetwork.stationIp}, but Studio could not save setup progress in this browser. Make browser storage available, then retry saving progress. Do not reinstall or resend Wi-Fi details.` });
        }
        return false;
      }
      if (wifiInstallRef.current !== context) return false;
      pendingSetupSaveRef.current = null;
      wifiInstallRef.current = null;
      if (!mountedRef.current) return;
      setCommissioning(completed);
      setSelectedStage('set-up-card');
      setInstallState('complete');
      return true;
    };

    const retrySavingSetupProgress = async () => {
      const pending = pendingSetupSaveRef.current;
      if (!pending || pending.context !== wifiInstallRef.current || savingSetupRef.current) return;
      savingSetupRef.current = true;
      setWifiStatus({ state: 'saving-progress', message: 'Saving the verified card setup progress in this browser…' });
      try { await completeWifiSetup(pending.postFlashNetwork); }
      catch {
        if (mountedRef.current && pendingSetupSaveRef.current?.context === pending.context
          && wifiInstallRef.current === pending.context) {
          setWifiStatus({ state: 'save-pending', message: 'This exact card joined Wi-Fi, but Studio could not confirm and save its setup progress. Keep the card connected and retry saving progress. If another tab changed setup, reload and verify this card before continuing.' });
        }
      }
      finally { savingSetupRef.current = false; }
    };

    const connectWifiUsb = async ({ choosePort = false } = {}) => {
      const context = wifiInstallRef.current;
      if (!context) return null;
      const previousStatus = wifiStatus;
      setWifiStatus({ state: 'connecting', message: 'Verifying this card and its installed firmware over USB…' });
      await wifiSessionRef.current?.close();
      wifiSessionRef.current = null;
      try {
        if (choosePort) context.port = await navigator.serial.requestPort();
        const session = await openUsbWifiSession({ port: context.port, expected: context.expected,
          helloReadyTimeoutMs: context.helloReadyTimeoutMs || 0 });
        if (!mountedRef.current) { await session.close(); return null; }
        reportInstallFirmwareEvidence({ ...session.identity, id: session.identity.cardId, source: 'usb-runtime' });
        if (context.kind === 'preserving-update') {
          preservingUsbRuntimeVerifiedRef.current = true;
          setPreservingUsbRuntimeVerified(true);
          const saved = readFirmwareUpdateSession();
          if (saved?.mode === 'usb' && saved.cardId === session.identity.cardId
            && saved.targetBuildId === session.identity.buildId
            && ['sending', 'verification-unknown'].includes(saved.phase)) {
            setRecoverySession(saveFirmwareUpdateSession({ ...saved, phase: 'restarting' }));
          }
        }
        const savedAttempt = context.kind === 'preserving-update'
          ? readFirmwareUpdateSession()?.usbWifiAttempt || context.attempt
          : context.flow.usbWifiAttempt;
        const stationIp = session.identity.stationIp || session.identity.handoffStationIp;
        if (stationIp) {
          wifiSessionRef.current = session;
          await completeWifiSetup({ state: 'station', stationIp });
          return null;
        }
        if (session.identity.freshInstallEligible !== true && session.identity.usbWifiChange !== true) {
          if (savedAttempt) {
            wifiSessionRef.current = session;
            try {
              const result = await session.resumeAttempt(savedAttempt);
              if (result.state === 'station') {
                await completeWifiSetup({ state: 'station', stationIp: result.stationIp });
                return null;
              }
            } catch { /* An old attempt cannot authorize a new credential write. */ }
            wifiSessionRef.current = null;
          }
          await session.close();
          setWifiStatus({ state: 'configured', message: 'This card requires its local setup page to change Wi-Fi. Its network address is still unconfirmed.' });
          return null;
        }
        wifiSessionRef.current = session;
        if (savedAttempt) {
          setWifiStatus({ state: 'joining', message: 'Checking the previous Wi-Fi attempt on this exact card…' });
          try {
            const result = await session.resumeAttempt(savedAttempt);
            if (!mountedRef.current) return null;
            if (result.state === 'station') {
              await completeWifiSetup({ state: 'station', stationIp: result.stationIp });
              return null;
            }
            setWifiStatus({ state: result.state, message: result.message, diagnostics: result.diagnostics });
            return session;
          } catch (error) {
            if (['timeout', 'disconnected', 'identity_mismatch', 'stale_boot'].includes(error?.code)) {
              await session.close();
              wifiSessionRef.current = null;
            }
            setWifiStatus({ state: 'error', message: error?.code === 'attempt_mismatch'
              ? 'This card restarted or another Wi-Fi attempt replaced the previous one. Check its local setup page, or enter the network details again.'
              : usbWifiErrorMessage(error?.code) });
            return wifiSessionRef.current;
          }
        }
        setWifiStatus({ state: 'ready', message: usbWifiSetupMessage(session.identity) });
        return session;
      } catch (error) {
        if (['timeout', 'disconnected', 'identity_mismatch', 'stale_boot'].includes(error?.code)) {
          await wifiSessionRef.current?.close();
          wifiSessionRef.current = null;
        }
        if (mountedRef.current) setWifiStatus(error?.name === 'NotFoundError'
          ? previousStatus
          : { state: 'error', message: usbWifiErrorMessage(error?.code) });
        if (context.kind === 'preserving-update' && !preservingUsbRuntimeVerifiedRef.current) {
          throw new Error(`${usbWifiErrorMessage(error?.code)} The update result remains unknown.`);
        }
        return null;
      }
    };

    const checkCurrentWifiUsbAttempt = async () => {
      const context = wifiInstallRef.current;
      const session = wifiSessionRef.current;
      const savedAttempt = context?.kind === 'preserving-update'
        ? readFirmwareUpdateSession()?.usbWifiAttempt || context.attempt
        : context?.flow?.usbWifiAttempt;
      if (!session || !savedAttempt) { await connectWifiUsb(); return; }
      if (wifiBusyRef.current) return;
      wifiBusyRef.current = true;
      setWifiStatus({ state: 'joining', message: 'Checking the current Wi-Fi attempt on this card…' });
      try {
        // A live verified USB session can read the exact attempt without
        // closing and reopening the native serial port. Reopening is reserved
        // for a genuinely disconnected session.
        const result = await session.resumeAttempt(savedAttempt);
        if (!mountedRef.current) return;
        if (result.state === 'station') await completeWifiSetup({ state: 'station', stationIp: result.stationIp });
        else setWifiStatus({ state: result.state, message: result.message, diagnostics: result.diagnostics });
      } catch (error) {
        if (['timeout', 'disconnected', 'identity_mismatch', 'stale_boot'].includes(error?.code)) {
          await session.close();
          if (wifiSessionRef.current === session) wifiSessionRef.current = null;
        }
        if (mountedRef.current) setWifiStatus({ state: 'error', message: error?.code === 'attempt_mismatch'
          ? 'This card restarted or another Wi-Fi attempt replaced the previous one. Check its local setup page, or enter the network details again.'
          : usbWifiErrorMessage(error?.code) });
      } finally { wifiBusyRef.current = false; }
    };

    const resumePreservingUsbWifi = async ({ port = null } = {}) => {
      setPreservingUsbStationHost('');
      const saved = readFirmwareUpdateSession();
      const target = updateReleaseState.state === 'ready' ? updateReleaseState.release.manifest : null;
      if (!saved || saved.mode !== 'usb' || !target || saved.cardId !== preservingCard?.id
        || saved.targetBuildId !== target.buildId || saved.targetFirmwareVersion !== target.firmwareVersion
        || saved.targetBuildNumber !== target.buildNumber
        || !['sending', 'verification-unknown', 'restarting', 'pending-reboot', 'probation', 'valid'].includes(saved.phase)) {
        throw new Error('The saved preserving update no longer matches this card and signed release. Reinspect the exact card before continuing.');
      }
      const resultUnknown = ['sending', 'verification-unknown'].includes(saved.phase);
      // A USB-only inspection may not have seen the old runtime boot ID. In
      // that case the already-proven old image and an exact new-build hello
      // with a nonempty boot ID establish the new running target. When the
      // old boot ID exists, openUsbWifiSession additionally rejects its reuse.
      preservingUsbRuntimeVerifiedRef.current = false;
      setPreservingUsbRuntimeVerified(false);
      let selectedPort = port;
      if (!selectedPort) {
        try { selectedPort = await selectEspSerialPort(); }
        catch (error) {
          if (error?.name === 'NotFoundError') return false;
          throw new Error('Could not select the updated USB card. Retry with the same card.');
        }
      }
      const usbInfo = selectedPort.getInfo?.();
      if (usbInfo?.usbVendorId === 0x1a86 && usbInfo?.usbProductId === 0x7523) {
        // This signed firmware's runtime identity is on the ESP32 native USB
        // interface. The CH340 UART can reach ROM, but resetting the board
        // through it cannot make that runtime response available there.
        throw new Error('The CH340 connection cannot report running firmware. Keep this cable connected and use Check running firmware over local network, or select the card’s native ESP32 USB connection.');
      }
      if (resultUnknown) {
        // A failed transfer may have left the card in the ESP ROM loader. The
        // retained port (or manual recovery's newly selected port) gets the
        // exact MAC check before the existing software reset; this path never
        // writes firmware or Wi-Fi credentials.
        const testConnect = import.meta.env.DEV && window.__LW_CONNECT_ESP_FOR_TEST__;
        const connection = await (typeof testConnect === 'function'
          ? testConnect({ port: selectedPort })
          : connectESP({ port: selectedPort }));
        selectedPort = connection.transport?.device;
        let exactHardware = false;
        try {
          const inspected = await inspectConnectedESP(connection.loader, connection.chip);
          const hardware = { ...inspected, ...validateInstallHardware(inspected) };
          if (hardware.cardId !== saved.cardId || !selectedPort) {
            throw new Error('USB selected a different card. The update result remains unknown.');
          }
          exactHardware = true;
        } finally {
          if (exactHardware) {
            const released = await releaseInspectedConnection(connection.loader, connection.transport);
            if (released !== true) {
              throw new Error('Studio could not release the exact card from ROM inspection. Close and reopen the Studio tab, then select this exact card to check its running firmware. No new update was started.');
            }
          }
          else await disconnectESP(connection.loader, connection.transport);
        }
      }
      wifiInstallRef.current = {
        kind: 'preserving-update', port: selectedPort, attempt: saved.usbWifiAttempt || null,
        helloReadyTimeoutMs: resultUnknown ? 12_000 : 0,
        expected: { cardId: saved.cardId, firmwareVersion: saved.targetFirmwareVersion,
          buildId: saved.targetBuildId, buildNumber: saved.targetBuildNumber,
          previousBootId: saved.previousBootId || '' },
      };
      setWifiStatus({ state: 'connecting', message: 'Checking the updated card over USB…' });
      await connectWifiUsb();
      if (!preservingUsbRuntimeVerifiedRef.current) {
        throw new Error('Studio could not verify the exact updated firmware and new boot over USB. The update result remains unknown; no data was sent.');
      }
      if (wifiInstallRef.current && wifiSessionRef.current) setInstallState('wifi-setup');
      return { verified: true, wifiReady: Boolean(wifiSessionRef.current) };
    };

    const joinWifiUsb = async (session = wifiSessionRef.current) => {
      if (!session || wifiBusyRef.current) return;
      wifiBusyRef.current = true;
      const credentials = { ssid: wifiSsid, password: wifiPassword, openNetwork: wifiOpenNetwork };
      setWifiPassword('');
      setWifiPasswordVisible(false);
      setWifiStatus({ state: 'joining', message: 'Sending Wi-Fi details to this card over USB and waiting for it to join…' });
      try {
        const result = await session.join(credentials, { onAttempt: async ({ id, bootId }) => {
          const context = wifiInstallRef.current;
          if (context.kind === 'preserving-update') {
            const saved = readFirmwareUpdateSession();
            if (!saved || saved.mode !== 'usb' || saved.cardId !== context.expected.cardId
              || saved.targetBuildId !== context.expected.buildId) {
              throw new Error('The saved preserving update changed before Wi-Fi was sent. Nothing was sent.');
            }
            const attempt = { id, bootId, generation: null };
            if (!saveFirmwareUpdateSession({ ...saved, usbWifiAttempt: attempt })) {
              throw new Error('Studio could not save the USB attempt identity before sending Wi-Fi details. Nothing was sent.');
            }
            context.attempt = attempt;
          } else {
            const latest = readCardCommissioning({ flowId: context.flow.flowId }) || context.flow;
            const next = recordCardUsbWifiAttempt(latest, { id, bootId });
            if (!await writeCardCommissioning(next)) throw new Error('Studio could not save the USB recovery identity before sending Wi-Fi details.');
            context.flow = next;
          }
        } });
        credentials.password = '';
        if (!mountedRef.current) return;
        if (result.state === 'station') {
          setWifiStatus({ state: 'joined', message: `This exact card joined at ${result.stationIp}. Verifying its local connection next.` });
          await completeWifiSetup({ state: 'station', stationIp: result.stationIp });
        } else setWifiStatus({ state: result.state, message: result.message, diagnostics: result.diagnostics });
      } catch (error) {
        if (['timeout', 'disconnected', 'identity_mismatch', 'stale_boot'].includes(error?.code)) {
          await wifiSessionRef.current?.close();
          wifiSessionRef.current = null;
        }
        if (mountedRef.current) setWifiStatus({ state: 'error', message: usbWifiErrorMessage(error?.code) });
      } finally { credentials.password = ''; wifiBusyRef.current = false; }
    };

    const scanWifiUsb = async () => {
      const session = wifiSessionRef.current;
      if (!session || wifiBusyRef.current) return;
      wifiBusyRef.current = true;
      setWifiStatus({ state: 'scanning', message: 'Scanning for nearby 2.4 GHz networks…' });
      try {
        const testDeadlineMs = import.meta.env.DEV && window.__LW_USB_WIFI_SCAN_DEADLINE_MS_FOR_TEST__;
        const deadline = Date.now() + (Number.isFinite(testDeadlineMs) ? Math.max(100, testDeadlineMs) : 20_000);
        const currentSession = () => mountedRef.current && wifiSessionRef.current === session;
        let result = null;
        let refresh = true;
        let waitingForBusy = false;
        let attempts = 0;
        while (currentSession()) {
          if (attempts > 0 && Date.now() >= deadline) break;
          attempts += 1;
          try {
            result = await session.scan({ refresh });
            if (!currentSession()) return;
            refresh = false;
            if (waitingForBusy && result.scanning) setWifiStatus({ state: 'scanning', message: 'Scanning for nearby 2.4 GHz networks…' });
            waitingForBusy = false;
            if (!result.scanning) break;
          } catch (error) {
            if (!currentSession()) return;
            if (error?.code !== 'busy') throw error;
            waitingForBusy = true;
            setWifiStatus({ state: 'scanning', message: 'Card is busy. Waiting to scan nearby networks…' });
          }
          if (Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, refresh ? 1_000 : 600));
        }
        if (!currentSession()) return;
        if (waitingForBusy) {
          setWifiStatus({ state: 'error', message: 'Card is busy. Try scanning again when Wi-Fi setup settles, or enter the network name.' });
          return;
        }
        setWifiNetworks(result.networks);
        setWifiStatus({ state: 'ready', message: result.scanning ? 'Scan is still running. Enter the network name or scan again.' : result.networks.length ? 'Choose a network below, or enter a hidden network name.' : 'No networks found. Enter the network name or try scanning again.' });
      } catch (error) {
        if (['timeout', 'disconnected', 'identity_mismatch', 'stale_boot'].includes(error?.code)) {
          await session.close();
          if (wifiSessionRef.current === session) wifiSessionRef.current = null;
        }
        if (mountedRef.current && (wifiSessionRef.current === session || !wifiSessionRef.current)) {
          setWifiStatus({ state: 'error', message: usbWifiErrorMessage(error?.code) });
        }
      } finally { wifiBusyRef.current = false; }
    };

    const wifiBusy = ['connecting', 'joining', 'scanning', 'saving-progress'].includes(wifiStatus.state);
    const pendingSetupSave = Boolean(pendingSetupSaveRef.current
      && pendingSetupSaveRef.current.context === wifiInstallRef.current);
    const hasSavedWifiAttempt = Boolean(wifiInstallRef.current?.kind === 'preserving-update'
      ? readFirmwareUpdateSession()?.usbWifiAttempt || wifiInstallRef.current.attempt
      : wifiInstallRef.current?.flow?.usbWifiAttempt);
    const preservingUsbWifi = wifiInstallRef.current?.kind === 'preserving-update';
    const checkingWifiUsb = wifiStatus.state === 'connecting';
    const usbSetupBlocked = installState === 'wifi-setup' && !wifiSessionRef.current && !pendingSetupSave;
    const openWifiSetupPage = () => {
      const result = openLocalCardPage('192.168.4.1', { path: '/?wifiSetup=1', reason: 'usb-wifi-fallback' });
      setWifiPageError(result.ok ? '' : 'The card setup page could not open. Allow the popup, then try again.');
    };
    const reconnectWifiSetup = () => {
      const flow = wifiInstallRef.current?.flow;
      if (flow) {
        setWifiPassword('');
        setWifiPasswordVisible(false);
        setCommissioning(readCardCommissioning({ flowId: flow.flowId }) || flow);
        setSelectedStage('install-safely');
        setInstallState('idle');
      }
      void onConnectCard?.(commissioningReconnectHost(flow, cardLink, {
        storedHost: readStoredCardHost(), history: readStoredCardHostHistory(),
      }));
    };
    const startFactoryReset = (expectedCardId = '') => {
      if (resumeUsbBusyRef.current || activeWifiUpdateCardId || wifiReadbackPending) return;
      setFactoryResetTarget(expectedCardId);
      setEraseConfirmed(false);
      setCardState({ state: 'idle', hardware: null, error: '' });
      wifiInstallRef.current = null;
      setWifiSsid('');
      setWifiPassword('');
      setWifiPasswordVisible(false);
      setWifiOpenNetwork(false);
      setWifiStatus({ state: 'idle', message: '' });
      setInstallState('idle');
      setSelectedStage('connect-card');
    };
    const usbSetupRecovery = (
      <section className="card install-action-card usb-wifi-form">
        <p role={wifiStatus.state === 'error' ? 'alert' : 'status'} data-testid="usb-wifi-status">{wifiStatus.message}</p>
        <div className="install-confirm-action">
          <button type="button" className="btn" onClick={() => { void connectWifiUsb(); }}>Retry USB setup</button>
          <button type="button" className="btn" onClick={() => { void connectWifiUsb({ choosePort: true }); }}>Select USB card again</button>
        </div>
        <p>If the card is already on Wi-Fi, connect this computer to the same Wi-Fi and reconnect.</p>
        <div className="install-confirm-action">
          <button type="button" className="btn primary" onClick={reconnectWifiSetup}>Reconnect over Wi-Fi</button>
        </div>
        <p>If you see <strong>{setupNetworkLabelForCardId(wifiInstallRef.current?.expected.cardId)}</strong>, join it in this computer’s Wi-Fi settings and open the card setup page. After the card joins your network, switch this computer back to that network and reconnect.</p>
        <div className="install-confirm-action">
          <button type="button" className="btn" onClick={openWifiSetupPage}>Use card setup page instead</button>
        </div>
        {wifiPageError && <p role="alert">{wifiPageError}</p>}
      </section>
    );
    const wifiForm = (
      <section className="card install-action-card usb-wifi-form" data-testid="usb-wifi-setup">
        <div className="install-action-copy">
          {installState !== 'wifi-setup' && <h2>Wi-Fi after installation</h2>}
          <p>{pendingSetupSave ? 'The card joined Wi-Fi. Save the verified setup result to continue.' : 'Choose your home or gallery 2.4 GHz Wi-Fi. Keep USB connected.'}</p>
          <details className="usb-wifi-help">
            <summary>Wi-Fi setup details</summary>
            <div>
              <p>Keep this computer on its normal network.</p>
              <p>Choose your home or gallery network, not the Lightweaver setup hotspot.</p>
              <p>If you do not know the network name, leave the fields blank and scan nearby networks from this card after installation.</p>
              <p>Wi-Fi names can use up to 32 bytes. Some non-English characters use more than one byte.</p>
              <p>Wi-Fi details go only to this verified card over USB. Studio never saves them.</p>
              <p>You can set up Wi-Fi later on the card setup page.</p>
            </div>
          </details>
        </div>
        <fieldset disabled={wifiBusy || pendingSetupSave || installState === 'installing' || (preservingUsbWifi && !preservingUsbRuntimeVerified)}>
          <label htmlFor="usb-wifi-ssid">Wi-Fi network name</label>
          <input id="usb-wifi-ssid" data-testid="usb-wifi-ssid" value={wifiSsid} onChange={event => setWifiSsid(event.target.value)} autoComplete="off" spellCheck={false} maxLength={32} placeholder="2.4 GHz network name" />
          {wifiNetworks.length > 0 && <select aria-label="Nearby Wi-Fi networks" value="" onChange={event => {
            const network = wifiNetworks[Number(event.target.value)];
            if (network) { setWifiSsid(network.ssid); setWifiOpenNetwork(!network.secure); setWifiPassword(''); setWifiPasswordVisible(false); }
          }}><option value="">Choose a nearby network</option>{wifiNetworks.map((network, index) => <option key={`${network.ssid}-${index}`} value={index}>{network.ssid}{network.secure ? '' : ' (open)'}</option>)}</select>}
          <label htmlFor="usb-wifi-password">Wi-Fi password</label>
          <div className="usb-wifi-password-row">
            <input id="usb-wifi-password" data-testid="usb-wifi-password" type={wifiPasswordVisible ? 'text' : 'password'} value={wifiPassword} onChange={event => setWifiPassword(event.target.value)} autoComplete="new-password" autoCapitalize="off" autoCorrect="off" spellCheck={false} maxLength={63} disabled={wifiOpenNetwork} />
            <button type="button" className="btn usb-wifi-password-toggle" aria-controls="usb-wifi-password" aria-label={`${wifiPasswordVisible ? 'Hide' : 'Show'} Wi-Fi password`} aria-pressed={wifiPasswordVisible} disabled={wifiOpenNetwork} onClick={() => setWifiPasswordVisible(visible => !visible)}>{wifiPasswordVisible ? 'Hide' : 'Show'}</button>
          </div>
          <label className="usb-wifi-open-network"><input type="checkbox" checked={wifiOpenNetwork} onChange={event => { setWifiOpenNetwork(event.target.checked); setWifiPassword(''); setWifiPasswordVisible(false); }} /> This is an open network (no password)</label>
        </fieldset>
        {installState === 'wifi-setup' && <>
          <p role={wifiStatus.state === 'save-pending' ? 'alert' : 'status'} data-testid="usb-wifi-status">{wifiStatus.message}</p>
          {wifiStatus.state === 'failed' && wifiStatus.diagnostics && <details className="usb-wifi-help" data-testid="usb-wifi-failure-details">
            <summary>Connection details</summary>
            <p>Stage: {wifiStatus.diagnostics.stage || 'not reported'}</p>
            <p>Driver reason: {wifiStatus.diagnostics.driverReason ?? 'not reported'}</p>
            {wifiStatus.diagnostics.cardNote && <p>Card note: {wifiStatus.diagnostics.cardNote}</p>}
          </details>}
          {wifiStatus.state === 'failed' && !wifiOpenNetwork && !wifiPassword && <p role="status" data-testid="usb-wifi-retry-guidance">Keep USB connected. Check or choose the gallery network, re-enter its password, then select “Join Wi-Fi over USB” again. You do not need to reinstall firmware.</p>}
          <div className="install-confirm-action">
            {pendingSetupSave ? <button type="button" className="btn primary" disabled={wifiBusy} onClick={retrySavingSetupProgress}>Retry saving setup progress</button>
              : wifiSessionRef.current ? <>
              <button type="button" className="btn" disabled={wifiBusy} onClick={checkCurrentWifiUsbAttempt}>{hasSavedWifiAttempt ? 'Check current attempt' : 'Reconnect USB setup'}</button>
              <button type="button" className="btn" disabled={wifiBusy} onClick={scanWifiUsb}>Scan nearby networks</button>
              {wifiStatus.state === 'pending' && <button type="button" className="btn" onClick={() => { void (async () => {
                setWifiStatus({ state: 'joining', message: 'Checking the current Wi-Fi attempt on this card…' });
                try {
                  const result = await wifiSessionRef.current.awaitAttempt();
                  if (result.state === 'station') await completeWifiSetup({ state: 'station', stationIp: result.stationIp });
                  else setWifiStatus({ state: result.state, message: result.message, diagnostics: result.diagnostics });
                } catch (error) { setWifiStatus({ state: 'error', message: usbWifiErrorMessage(error?.code) }); }
              })(); }}>Check current attempt</button>}
              <button type="button" className="btn primary" disabled={wifiBusy || !wifiSsid || (!wifiOpenNetwork && !wifiPassword)} onClick={() => { void joinWifiUsb(); }}>Join Wi-Fi over USB</button>
            </> : null}
            {!pendingSetupSave && <button type="button" className="btn" disabled={wifiBusy} onClick={openWifiSetupPage}>Use card setup page instead</button>}
          </div>
          {!pendingSetupSave && <p>To use the card setup page, first join the card’s Lightweaver setup network on this computer.</p>}
          {wifiPageError && <p role="alert">{wifiPageError}</p>}
          <p>USB verifies this exact card and its Wi-Fi result. Studio checks its local page before enabling controls.</p>
        </>}
      </section>
    );

    const install = async () => {
      if (!eraseConfirmed || cardState.state !== 'ready' || releaseState.state !== 'ready' || installingRef.current) return;
      if (factoryResetTarget && cardState.hardware.cardId !== factoryResetTarget) return;
      installingRef.current = true;
      if (inspectionRef.current) clearActiveUsbInspection(inspectionRef.current);
      inspectionRef.current = null;
      await stopFirmwareRead();
      if (inspectionInvalidRef.current) {
        installingRef.current = false;
        await releaseHeldInspection({ clearRegistry: true, preserveState: true, invalidate: true });
        setCardState({ state: 'error', hardware: null,
          error: 'USB firmware inspection failed. Select this exact USB card again before installing. Nothing was written.' });
        return;
      }
      const { manifest, bytes } = releaseState.release;
      const file = new File([bytes], `lightweaver-${manifest.firmwareVersion}.bin`, { type: 'application/octet-stream' });
      setInstallState('installing');
      setProgress(0);
      let handedToFlashWorkflow = false;
      try {
        const record = await persistProject();
        const started = beginCardCommissioning({
          source: 'web-serial',
          operation: 'install-current-release',
          strategy: 'clean-recovery',
          projectRecord: record,
          projectRevision: projectLifecycle.editedRevision,
          projectGeneration: projectLifecycle.generation,
          installTarget: {
            id: cardState.hardware.cardId,
            firmwareVersion: releaseState.release.manifest.firmwareVersion,
            buildId: releaseState.release.manifest.buildId,
            buildNumber: releaseState.release.manifest.buildNumber,
            previousBootId: cardLink?.card?.id === cardState.hardware.cardId ? cardLink?.readiness?.bootId : '',
          },
        });
        if (!await writeCardCommissioning(started)) {
          throw new Error('Studio could not save the card setup recovery step. Make browser storage available, then find this exact card and retry. Nothing was written');
        }
        setCommissioning(started);
        // Keep the granted Web Serial port: flashFirmwareAndRelease closes the
        // esptool transport, but the permission survives, so the same port can
        // be reopened at 115200 to watch the card narrate its own boot.
        const serialPort = transportRef.current?.device || null;
        handedToFlashWorkflow = true;
        await flashFirmwareAndRelease({
          loader: loaderRef.current,
          transport: transportRef.current,
          file,
          address: 0,
          eraseAll: true,
          flashFirmware,
          onProgress: setProgress,
        });
        loaderRef.current = null;
        transportRef.current = null;
        installingRef.current = false;
        setProgress(1);
        beginInstallFirmwareVerification({
          cardId: cardState.hardware.cardId,
          buildNumber: releaseState.release.manifest.buildNumber,
          buildId: releaseState.release.manifest.buildId,
          previousBuildId: cardState.hardware.buildId,
          previousBootId: cardLink?.readiness?.bootId,
        });
        setCardState(previous => ({ state: 'verifying', hardware: previous.hardware, error: '' }));
        wifiInstallRef.current = {
          flow: started, port: serialPort,
          expected: { cardId: cardState.hardware.cardId, firmwareVersion: manifest.firmwareVersion,
            buildId: manifest.buildId, buildNumber: manifest.buildNumber,
            previousBootId: cardLink?.card?.id === cardState.hardware.cardId ? cardLink?.readiness?.bootId : '' },
        };
        setInstallState('wifi-setup');
        const session = await connectWifiUsb();
        if (session && wifiSsid && (wifiOpenNetwork || wifiPassword)) await joinWifiUsb(session);
      } catch (error) {
        if (!handedToFlashWorkflow) {
          await releaseInspectedConnection(loaderRef.current, transportRef.current);
        }
        loaderRef.current = null;
        transportRef.current = null;
        installingRef.current = false;
        setInstallState('error');
        setCardState({ state: 'error', hardware: null, error: `Installation stopped: ${error?.message || String(error)}. USB was released.` });
      }
    };

    const openStage = async (stage) => {
      if (findingRef.current || installState === 'installing' || installState === 'observing' || installState === 'wifi-setup') return;
      let inspectedCardId = cardState.state === 'ready' ? cardState.hardware?.cardId : '';
      // USB inspection holds the ESP32-S3 in its ROM loader while reading the
      // installed firmware. The setup and light-check steps need the running
      // card application, so restart it and release COM before opening either
      // step. Otherwise its setup AP disappears while Studio keeps trying an
      // old station address.
      if (inspectionRef.current && stage !== 'connect-card' && stage !== 'install-safely') {
        const { released, cardId } = await releaseActiveUsbInspection();
        if (!released) {
          setCardState(previous => ({
            ...previous,
            state: 'error',
            error: 'Studio could not restart this card after USB inspection. Close other serial tools, then try again.',
          }));
          return;
        }
        inspectedCardId = cardId || inspectedCardId;
        requireFreshRuntimeAfterUsbInspection(cardId);
        setUsbInspectionReleasedForSetup(true);
      }
      let flow = readCardCommissioning() || commissioning;
      const official = releaseState.state === 'ready' ? releaseState.release.manifest : null;
      const priorFirmware = installedFirmware || cardLink?.card || readPersistedCardIdentity();
      const priorCardId = priorFirmware?.id || priorFirmware?.cardId || '';
      const remembered = !inspectedCardId || priorCardId === inspectedCardId ? priorFirmware : null;
      if (!flow && (stage === 'set-up-card' || stage === 'check-lights')) {
        const project = serializeProject();
        flow = beginCardCommissioning({
          source: 'web-serial',
          operation: 'install-current-release',
          projectRecord: {
            id: project?.id || 'studio-project',
            updatedAt: Date.now(),
            project,
          },
          projectRevision: projectLifecycle.editedRevision,
          projectGeneration: Number.isSafeInteger(projectLifecycle.generation) ? projectLifecycle.generation : 0,
          installTarget: {
            // ROM proves the card ID. The running firmware still needs its own readback.
            id: inspectedCardId || priorCardId,
            firmwareVersion: official?.firmwareVersion || remembered?.firmwareVersion || '',
            buildId: remembered?.buildId || official?.buildId || '',
          },
        });
      }
      if (flow) {
        const card = remembered && {
          ...remembered,
          firmwareVersion: updatePlan.state === 'same' && official?.firmwareVersion
            ? official.firmwareVersion
            : remembered.firmwareVersion,
          buildId: remembered.buildId || official?.buildId,
        };
        try {
          const next = selectCardCommissioningStage(flow, stage, { card });
          await writeCardCommissioning(next);
          setCommissioning(next);
        } catch {
          try {
            const fresh = readCardCommissioning();
            if (fresh) {
              const next = selectCardCommissioningStage(fresh, stage, { card });
              await writeCardCommissioning(next);
              setCommissioning(next);
            }
          } catch {
            // The clicked step still opens. A stale persist must not lock the map.
          }
        }
      }
      setSelectedStage(stage);
    };

    const showCommissioningPanel = !wifiUpdateActive && !wifiReadbackPending && installState !== 'wifi-setup' && (selectedStage === 'set-up-card' || selectedStage === 'check-lights'
      || (selectedStage === 'install-safely' && commissioning?.flowId && (
        (!factoryReset && interruptedInstallFlowId === commissioning.flowId)
        || wifiInstallRef.current?.flow?.flowId === commissioning.flowId)));
    if (showCommissioningPanel) {
      const interruptedUsbFlow = selectedStage === 'install-safely' && commissioning?.source === 'web-serial'
        && ['install-current-release', 'inspect-card'].includes(commissioning?.operation)
        && commissioning?.installTarget?.buildNumber != null
        ? commissioning : null;
      const observedDifferentInstall = Boolean(interruptedUsbFlow
        && ['connected-bridge', 'connected-direct'].includes(cardLink?.state)
        && cardLink?.validatedBootId && cardLink?.card?.id
        && (cardLink.card.id !== interruptedUsbFlow.installTarget.id
          || cardLink.card.firmwareVersion !== interruptedUsbFlow.installTarget.firmwareVersion
          || cardLink.card.buildId !== interruptedUsbFlow.installTarget.buildId));
      const resumeUsb = async () => {
        if (resumeUsbBusyRef.current || !interruptedUsbFlow || observedDifferentInstall || releaseState.state !== 'ready') return;
        resumeUsbBusyRef.current = true;
        setResumeUsbBusy(true);
        try {
          const target = interruptedUsbFlow.installTarget;
          const manifest = releaseState.release.manifest;
          if (target.id === '' || target.buildId !== manifest.buildId
            || target.firmwareVersion !== manifest.firmwareVersion || target.buildNumber !== manifest.buildNumber) {
            setWifiStatus({ state: 'error', message: 'The signed release has changed since this card was installed. Use its local setup page to finish Wi-Fi.' });
            return;
          }
          let port;
          try { port = await selectEspSerialPort(); }
          catch (error) { if (error?.name !== 'NotFoundError') setWifiStatus({ state: 'error', message: 'Could not select the installed USB card. Retry or use its local setup page.' }); return; }
          wifiInstallRef.current = {
            flow: interruptedUsbFlow, port,
            expected: { cardId: target.id, firmwareVersion: target.firmwareVersion,
              buildId: target.buildId, buildNumber: target.buildNumber,
              previousBootId: target.previousBootId || '' },
          };
          setInstallState('wifi-setup');
          await connectWifiUsb();
        } finally {
          resumeUsbBusyRef.current = false;
          if (mountedRef.current) setResumeUsbBusy(false);
        }
      };
      return (
        <div className={`install-flow${embedded ? ' embedded' : ''}`} aria-live="polite">
          <CardCommissioningPanel
            result={null}
            link={cardLink}
            onReconnect={(host) => onConnectCard?.(host)}
            onComplete={onCommissioningComplete}
            onReturnToConnection={onReturnToConnection}
            onSelectStage={stage => { void openStage(stage); }}
            viewStage={selectedStage}
            interruptedUsbRecovery={interruptedUsbFlow ? {
              onResume: () => { void resumeUsb(); },
              disabled: releaseState.state !== 'ready' || resumeUsbBusy,
              mismatch: observedDifferentInstall,
              error: wifiStatus.state === 'error' ? wifiStatus.message : '',
              onFactoryReset: () => startFactoryReset(interruptedUsbFlow.installTarget.id),
            } : null}
            usbInspectionReleasedForSetup={usbInspectionReleasedForSetup
              || cardRestartedAfterUsbInspection(commissioning?.expectedCard?.id)}
            readProjectEvidence={readCardProjectEvidence}
            readCandidateEvidence={readCardWiringCandidateEvidence}
          />
        </div>
      );
    }

    if (awaitingRememberedCardLink) {
      return (
        <div className={`install-flow${embedded ? ' embedded' : ''}`} aria-live="polite">
          <div className="install-task">
            <CardCommissioningSteps
              stage={selectedStage}
              disabled={cardState.state === 'finding'}
              onSelect={stage => { void openStage(stage); }}
            />
            <header className="card install-intro install-checking-card" role="status" data-testid="install-checking-card">
              <InstallHeading>Checking card…</InstallHeading>
              <p>Studio remembers a Lightweaver card and is checking whether it is still here before offering to erase anything.</p>
            </header>
          </div>
        </div>
      );
    }

    if (installState === 'wifi-setup') return (
      <div className={`install-flow${embedded ? ' embedded' : ''}`}><div className="install-task">
        <header className="install-intro">
          {!checkingWifiUsb && !usbSetupBlocked && <div className="eyebrow">{preservingUsbWifi ? 'Firmware updated' : 'Firmware installed'}</div>}
          <InstallHeading>{pendingSetupSave ? 'Save card setup progress' : checkingWifiUsb ? 'Checking card Wi-Fi' : usbSetupBlocked ? (wifiStatus.state === 'configured' ? 'Reconnect your card' : 'Could not verify the card over USB') : 'Connect to Wi-Fi'}</InstallHeading>
        </header>
        {checkingWifiUsb ? <p role="status" data-testid="usb-wifi-status">{wifiStatus.message}</p> : usbSetupBlocked ? usbSetupRecovery : wifiForm}
      </div></div>
    );
    const switchToPreservingUsb = () => {
      setSelectedUsbUpdateCard(connectedUpdateCard || usbUpdateCard || preservingCard);
      setPreferUsbUpdate(true);
    };
    // A matching revision alone blocks a redundant firmware write. A current
    // result also needs this running card's signed version and build number.
    const verifiedCurrent = alreadyOnPublishedFirmware && preservingMode === 'wifi'
      && !recoverySession && cardLifecycle?.exactCard && cardLifecycle.installedControlsReady
      && updateReadiness.cardId === preservingCard?.id && updateReadiness.bootId
      && updateReadiness.firmwareVersion === publishedManifest.firmwareVersion
      && Number.isSafeInteger(publishedManifest.buildNumber) && publishedManifest.buildNumber > 0
      && updateReadiness.buildNumber === publishedManifest.buildNumber;
    if (verifiedCurrent) {
      return (
        <div className={`install-flow${embedded ? ' embedded' : ''}`}>
          <div className="install-task">
            <section className="card install-action-card preserving-update-panel" data-testid="preserving-update-panel">
              <div className="install-action-copy">
                <InstallHeading>Firmware is up to date</InstallHeading>
                <p data-testid="preserving-release-status">Card {preservingCard.id} is running the verified release.</p>
                <strong>{publishedManifest.firmwareVersion} · {formatFirmwareBuildLabel(publishedManifest)}</strong>
              </div>
              <div className="preserving-update-choice">
                <a className="btn primary" href="#screen=card&section=overview">Back to Card</a>
                {capabilities.canWebSerialInstall && (
                  <details className="preserving-update-details preserving-update-alternative">
                    <summary>Need another way?</summary>
                    <button className="btn" type="button" onClick={switchToPreservingUsb}>Reinstall this build over USB while keeping card data</button>
                    <button className="btn" type="button" onClick={() => startFactoryReset(preservingCard.id)}>Factory reset and reinstall</button>
                  </details>
                )}
              </div>
            </section>
          </div>
        </div>
      );
    }
    const releaseReady = releaseState.state === 'ready';
    return (
      <div className={`install-flow${embedded ? ' embedded' : ''}`} aria-live="polite">
        <div className="install-task">
          <CardCommissioningSteps
            stage={selectedStage}
            disabled={wifiUpdateActive || wifiReadbackPending || cardState.state === 'finding'
              || installState === 'installing' || installState === 'observing'}
            onSelect={stage => { void openStage(stage); }}
          />

          {rememberedCardLinkUnreachable && (
            <div className="install-release error" role="status" data-testid="install-remembered-card-unreachable">
              <p>Studio can’t reach the Lightweaver card it remembers ({rememberedCardIdentity?.id || 'this card'}). It may be off, out of range, or on a different Wi-Fi network.</p>
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setCheckRetryToken(token => token + 1);
                  onConnectCard?.(cardConnectionOptionsFor(cardLink, cardLink?.host).host || '');
                }}
              >
                Try again
              </button>
            </div>
          )}

          <header className="install-intro">
            <InstallHeading>{factoryReset ? 'Factory reset and reinstall' : preservingMode ? 'Update Lightweaver' : 'Install Lightweaver'}</InstallHeading>
            {factoryReset && <p>Factory reset permanently removes Wi-Fi, projects, patterns, wiring, and settings from the card. Connect the card by USB to verify it before erasing.</p>}
            {!preservingMode && releaseState.state !== 'ready' && <div className={`install-release ${releaseState.state}`} role="status">
              {releaseState.state === 'loading' && 'Verifying the official Lightweaver release…'}
              {releaseState.state === 'error' && `Official firmware could not be verified. Nothing can be installed. ${releaseState.error}`}
            </div>}
            {!preservingMode && releaseState.state === 'error' && (
              <button className="btn" type="button" onClick={() => setReleaseAttempt(attempt => attempt + 1)}>Retry official firmware</button>
            )}
          </header>

          {preservingMode && preservingCard && (
            <PreservingUpdatePanel
              mode={preservingMode}
              card={preservingCard}
              factoryUpdateReady={factoryUpdateReady}
              cardLifecycle={cardLifecycle}
              readiness={updateReadiness}
              release={updateReleaseState.state === 'ready' ? updateReleaseState.release : null}
              recoveryOnly={recoveryOnly}
              releaseStatus={updateReleaseState}
              wifiReadbackTarget={wifiReadbackTarget}
              wifiUpdateActive={wifiUpdateActive}
              onRetryRelease={() => setReleaseAttempt(attempt => attempt + 1)}
              loaderRef={loaderRef}
              transportRef={transportRef}
              usbInspectionInvalidRef={inspectionInvalidRef}
              canWebSerialInstall={capabilities.canWebSerialInstall}
              onSwitchToUsb={switchToPreservingUsb}
              onFactoryReset={capabilities.canWebSerialInstall && cardState.state !== 'finding' ? () => startFactoryReset(preservingCard.id) : undefined}
              alreadyOnPublishedFirmware={alreadyOnPublishedFirmware}
              usbInspectionReady={usbInspectionReady}
              usbInspectionError={cardState.state === 'error' ? cardState.error : ''}
              usbInspectionBusy={cardState.state === 'finding'}
              onUsbReleased={() => {
                if (inspectionRef.current) clearActiveUsbInspection(inspectionRef.current);
                inspectionRef.current = null;
                setCardState({ state: 'reconnecting', hardware: null, error: '' });
              }}
              onUsbBootstrapComplete={({ port }) => resumePreservingUsbWifi({ port })}
              onResumeUsbWifi={() => resumePreservingUsbWifi()}
              usbJoinedHost={preservingUsbStationHost}
              cardLink={cardLink}
              onReconnectCard={onConnectCard}
              reconnectHost={cardLink?.host || updateReadiness?.host || ''}
              onFirmwareRecoveryState={onFirmwareRecoveryState}
              onVerificationRegion={onVerificationRegion}
              onFirmwareSession={rememberFirmwareSession}
            />
          )}
          {preservingMode !== 'wifi' && (capabilities.canWebSerialInstall || preservingFixture) && (
          <section className="card install-action-card install-card-check">
            {preservingMode && !releaseReady && <div className={`install-card-release install-release ${releaseState.state}`} role="status">
              <div>
                {releaseState.state === 'loading' ? 'Verifying official firmware before USB card discovery…'
                  : `Official firmware could not be verified. USB card discovery is unavailable. ${releaseState.error}`}
                {releaseState.state === 'error' && <button className="btn" type="button" onClick={() => setReleaseAttempt(attempt => attempt + 1)}>Retry official firmware</button>}
              </div>
            </div>}
            <div className="install-action-copy">
              <h2>{cardState.state === 'ready' ? 'This card and its firmware' : 'Find your connected card'}</h2>
              {cardState.state !== 'ready' && <p>Select the USB card to check its identity.</p>}
              {usbHelloNote && <p role="status" data-testid="usb-hello-result">{usbHelloNote}</p>}
              {usbHelloCard && cardState.state !== 'finding' && (
                <button className="btn" type="button" data-testid="usb-hello-change-wifi" onClick={changeWifiOverUsb}>
                  {CHANGE_WIFI_OVER_USB_LABEL}
                </button>
              )}
            </div>
            <button className="btn-lg" type="button" onClick={findCard} disabled={!releaseReady || cardState.state === 'finding' || installState === 'installing' || installState === 'observing'}>
              {cardState.state === 'finding' ? 'Checking this card…' : cardState.state === 'ready' ? 'Change connected card' : 'Find connected card'}
            </button>
            {!preservingMode && !factoryReset && installState === 'idle' && cardState.state === 'idle' && (
              <button className="btn" type="button" onClick={() => startFactoryReset(readFirmwareUpdateSession()?.cardId)}>Factory reset and reinstall</button>
            )}
            {cardState.state === 'ready' && (
              <div className="install-check-ok" data-testid="install-card-identity">
                <strong>ESP32-S3 card confirmed</strong>
                <dl>
                  <dt>Card</dt><dd>{cardState.hardware.cardId}</dd>
                  <dt>Hardware</dt><dd>ESP32-S3 · 16 MB</dd>
                </dl>
                {usbFirmwareRead.state === 'reading' && (
                  <ProgressRail
                    testId="install-card-installed-firmware"
                    label="Reading firmware on this card"
                    value={usbFirmwareRead.totalBytes > 0 ? usbFirmwareRead.progress : null}
                    caption={usbFirmwareRead.totalBytes > 0
                      ? `${fmtSize(usbFirmwareRead.bytesRead)} of ${fmtSize(usbFirmwareRead.totalBytes)}`
                      : 'Waiting for the card to report how much there is to read'}
                    state={usbFirmwareRead.totalBytes > 0 ? 'active' : 'waiting'}
                  />
                )}
                {usbFirmwareRead.state === 'unproven' && <p role="status">USB found a Lightweaver app image, but could not verify which firmware is running.</p>}
                {usbFirmwareRead.state === 'identity-only' && <p role="status">USB verified the card’s identity. Check its running firmware above.</p>}
              </div>
            )}
            {!preservingMode && releaseReady && (
              <div className={`install-update-plan is-${updatePlan.state}`} data-testid="install-update-plan" role="status">
                <div className="install-firmware-summary">
                  <span>{cardState.state !== 'ready' && updatePlan.installedLabel ? 'Last known firmware' : 'Current firmware'}</span>
                  <strong>{updatePlan.installedLabel || (cardState.state === 'ready' ? 'Unknown' : 'Not checked yet')}</strong>
                  <span>Install</span>
                  <strong>Official Lightweaver {releaseState.release.manifest.firmwareVersion} · {formatFirmwareBuildLabel(releaseState.release.manifest)} verified and ready</strong>
                </div>
                {(cardState.state === 'ready' || updatePlan.state !== 'unknown') && <p className="install-update-headline">{{
                  unknown: 'USB confirmed the card, but its current firmware is still unknown.',
                  same: 'This build is already on the card. Reinstalling still erases it.',
                  update: 'This will update the card to the verified build.',
                  downgrade: 'Warning: the verified build is older than the firmware on this card.',
                  sideways: 'These builds cannot be compared. Installing replaces the current firmware.',
                }[updatePlan.state]}</p>}
              </div>
            )}
          </section>
          )}

          {!factoryReset && !preservingMode && releaseReady && wifiForm}

          {cardState.state === 'ready' && !preservingMode && (
            <section className="card install-action-card install-confirm">
              <div className="install-action-copy">
                <h2>Confirm the reset</h2>
                <p>Installing Lightweaver erases the card's current firmware, Wi-Fi details, patterns, and settings. Your Studio project stays here.</p>
              </div>
              <label>
                <input type="checkbox" checked={eraseConfirmed} onChange={(event) => setEraseConfirmed(event.target.checked)} />
                <span>I understand this will erase everything currently stored on this card.</span>
              </label>
              <div className="install-confirm-action">
                <button className="btn-lg" type="button" onClick={install} disabled={!eraseConfirmed || installState === 'installing' || installState === 'observing'}>
                  {installState === 'installing'
                    ? 'Installing…'
                    : installState === 'observing'
                      ? 'Checking how the card restarted…'
                      : 'Erase card and install Lightweaver'}
                </button>
                {installState === 'installing' && (
                  <ProgressRail
                    testId="install-progress"
                    label="Installing Lightweaver"
                    value={progress}
                    caption="Keep the USB cable connected"
                  />
                )}
              </div>
            </section>
          )}

          {installState === 'observing' && (
            <div className="install-release ready install-observing" role="status">
              Installed. Watching this card restart over USB so Studio knows whether it starts its setup hotspot or rejoins a Wi-Fi network it already had. Keep the USB cable connected.
            </div>
          )}
        </div>
      </div>
    );
  }

  function FlashScreen(props) {
    const installMode = typeof window !== 'undefined' && new URLSearchParams(window.location.hash.slice(1)).get('mode') === 'install';
    return installMode ? <AutomaticInstallScreen {...props} /> : <TechnicianFlashScreen />;
  }

export { AutomaticInstallScreen, FlashScreen, TechnicianFlashScreen };
