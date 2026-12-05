import React, { useEffect, useRef, useState } from 'react';
import { WIRING_DISCOVERY_LINK, WiringPinEvidence, WiringReplacementLinks, wiringPinEvidence } from './WiringPinEvidence.jsx';
import { isUncountedHeadroomCount } from '../../lib/discoveryCommit.js';
import { designPixelTotal } from '../../lib/designCapacity.js';
import { useProject } from '../../state/ProjectContext.jsx';
import { pushLiveHardwareToCard } from '../../lib/cardLiveControl.js';
import { cardPowerCeilingReleased, heldCardPowerCeiling, readCardStatusEnvelope, releaseCardPowerCeiling } from '../../lib/cardPushClient.js';
import { cardConnectionOptionsFor, cardLoadMethodForProtocol } from '../../lib/cardConnection.js';
import { readPowerSupplySettings, withPowerSupplySettings } from '../../lib/powerSupplySettings.js';
import { describePowerDraw, formatSupplyRange, recommendPowerRange } from '../../lib/powerRecommendation.js';
import { readCardCommissioningVerification } from '../../lib/cardInstallGate.js';
import { cardCrashLine, formatCardCrashDetails, parseCardCrashReport } from '../../lib/cardCrashReport.js';
import { isDevelopmentFirmwareBuildId } from '../../lib/footerFirmwareStatus.js';
import { formatGpio } from '../../lib/cardPinout.js';
import { writeStudioStripProfile } from '../../lib/patternLabPreviewCalibration.js';
import { saveCardHomeName } from '../../lib/cardHomeName.js';
import { CARD_NAME_MAX_BYTES } from '../../lib/cardNameRules.js';
import { useCardHomeName } from '../../v3/useCardHomeName.js';
import '../../styles/lw-card-facts.css';

// Card Home's facts: the numbers an owner changes at any moment, without
// walking a ladder. One module, two columns, and the common edits happen
// right in the row (surveyed 2026-09-11, round 7):
//   card name         pencil, then type and Enter: the card's own name when its
//                     firmware holds one, this browser and the account too
//   light count       −/+/type, then Set: the same write Setup's "Use this
//                     count" makes (project parts + the card, then warm
//                     white so the owner can see the count), supplied by
//                     SetupScreen as `countEditor`
//   colour order      RGB/GRB/BRG keys, tried on the strip right now
//                     (pushLiveHardwareToCard, read back from the exact
//                     card); "Check colors" is still the two-question
//                     confirmation (StripColorOrderCheck in the Hardware fold)
//   power             a recommended supply range for the light count (most
//                     looks to all white); the supply typed in the row is
//                     reference only, and the card never dims for power
//   brightness limit  a fader in the row (led.brightnessLimit)
//   outputs / pins    Installer for a re-test, Layout for planned wiring
//   artwork placement Layout → Draw, optional
//   card release      the update screen
//   health            Verified blank cards continue setup; configured cards
//                     keep Verify hardware / Recover lights and last result
// Nothing here writes a project to the card; the install control stays the
// one writer. Live colour previews are ephemeral until Save to card.

const COLOR_ORDERS = ['RGB', 'GRB', 'BRG'];

// Small inline icons (24 grid, 1.75 stroke, round). Owned here so this file
// does not depend on the shell's icon module.
function Svg({ children, className = 'lw-ico' }) {
  return <svg className={className} viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{children}</svg>;
}
const Icon = {
  Verify: () => <Svg><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.8 2.8L16 9.5" /></Svg>,
  Recover: () => <Svg><path d="M4 12a8 8 0 1 0 2.6-5.9" /><path d="M4 4.5v4h4" /></Svg>,
  Clear: () => <Svg><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></Svg>,
  Colors: () => <Svg><circle cx="9" cy="9.5" r="4.5" /><circle cx="15" cy="9.5" r="4.5" /><circle cx="12" cy="15" r="4.5" /></Svg>,
  Chevron: () => <Svg className="lw-ico lw-chev"><path d="m6 9 6 6 6-6" /></Svg>,
  Pencil: () => <Svg><path d="M4 20h4L19 9l-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></Svg>,
  Go: () => <Svg><path d="m9 6 6 6-6 6" /></Svg>,
};


function discoveryEvidence(project) {
  const outputs = (Array.isArray(project?.portRoles) ? project.portRoles : [])
    .filter(output => output?.role === 'strip' && Number(output.pixelCount) > 0);
  // The count is what the project's strips hold NOW. The Find my strips
  // record (portRoles) keeps the count first measured; a later change in
  // Layout or a Set here moves the strips, not that record, so the row read
  // the old number and refused to save it ("Save to card" disabled at the
  // original count). The record still decides whether the strip was counted.
  // D10, todo/plans/practice-card-interruptions.md.
  const strips = Array.isArray(project?.layout?.strips) ? project.layout.strips : [];
  const stripTotal = strips.reduce((sum, strip) => sum + (Number(strip?.pixelCount) > 0 ? Number(strip.pixelCount) : 0), 0);
  return {
    count: stripTotal > 0 && outputs.length > 0
      ? stripTotal
      : outputs.reduce((sum, output) => sum + Number(output.pixelCount || 0), 0),
    counted: outputs.length > 0 && !outputs.every(output => isUncountedHeadroomCount(output.pixelCount)),
  };
}

function Row({ label, hint, hintTone, children, testId, last, note, action, block, wrapHint }) {
  const long = typeof hint === 'string' && hint.length > 24;
  return (
    <div className={`lw-fact${last ? ' is-last' : ''}${block ? ' is-block' : ''}`} data-testid={testId}>
      <span className="kk">{label}</span>
      {children != null && <div className={block ? 'lw-fact-blk' : 'lw-fact-v'}>{children}</div>}
      {hint && <span className={`hh${hintTone ? ` is-${hintTone}` : ''}${long ? ' is-long' : ''}${wrapHint ? ' is-wrap' : ''}`} title={hint}>{hint}</span>}
      {action}
      {note}
    </div>
  );
}

function CopyCrashDetails({ text }) {
  const [copied, setCopied] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('Copied');
    } catch {
      setCopied('Could not copy');
    }
  };
  return (
    <div className="hh">
      <button type="button" className="btn ghost-sm" data-testid="card-crash-copy" onClick={copy}>Copy crash details</button>
      {copied && <span role="status" data-testid="card-crash-copied"> {copied}</span>}
    </div>
  );
}

function Readout({ children, dim, testId }) {
  return <span className={`lw-rv${dim ? ' is-dim' : ''}`} data-testid={testId}>{children}</span>;
}

function formatWhen(at) {
  if (!at) return '';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function CardFacts({
  currentProject, cardLink, cardHost, firmwareStatus, arrival, pendingInstallationVerification,
  onReviewInstalledLooks, onCheckColors, go, health = null, countEditor = null,
}) {
  const { wiring, compiledWiring, standaloneController, setStandaloneController } = useProject();
  const led = currentProject?.devices?.standaloneController?.led || {};
  const evidence = discoveryEvidence(currentProject);
  const pinEvidence = wiringPinEvidence({ wiring, compiledWiring, portRoles: currentProject?.portRoles, cardLink, projectId: currentProject?.id, origin: currentProject?.origin });
  const count = evidence.counted ? Number(evidence.count || 0) : 0;
  const colorConfirmed = readCardCommissioningVerification({ standaloneController: currentProject?.devices?.standaloneController }).colorConfirmed;
  const strips = Array.isArray(currentProject?.layout?.strips) ? currentProject.layout.strips : [];
  const drawn = currentProject?.layout?.starterPending === false && strips.length > 0;
  const designCount = drawn ? designPixelTotal(strips) : 0;
  const powerSupply = readPowerSupplySettings(standaloneController);
  const powerLedCount = count || designCount;
  const powerRange = recommendPowerRange({ ledCount: powerLedCount, milliampsPerPixel: powerSupply.milliampsPerPixel });
  const brightness255 = Math.round((Number.isFinite(Number(led.brightnessLimit)) ? Number(led.brightnessLimit) : 0.45) * 255);
  const installedBuild = Number.isSafeInteger(firmwareStatus?.installedBuildNumber)
    ? firmwareStatus.installedBuildNumber
    : (Number.isSafeInteger(cardLink?.readiness?.buildNumber) ? cardLink.readiness.buildNumber : null);
  const developmentBuild = isDevelopmentFirmwareBuildId(cardLink?.readiness?.buildId || cardLink?.card?.buildId);
  const installedBuildLabel = developmentBuild ? 'dev' : installedBuild > 0 ? installedBuild : null;
  // The card's last crash (firmware 1.2.7+, /api/status lastCrash). A
  // diagnosis for support, not a task: it lives in the Health row, only when
  // a crash is recorded, never as a banner (todo/plans/crash-recorder.md).
  const crashReport = parseCardCrashReport(cardLink?.readiness);
  const crashLine = cardCrashLine(crashReport);
  const crashDetails = formatCardCrashDetails(crashReport, {
    cardId: cardLink?.card?.id || cardLink?.readiness?.cardId || '',
    firmwareVersion: cardLink?.readiness?.firmwareVersion || '',
    buildNumber: installedBuild,
  });
  const releaseBuild = Number.isSafeInteger(firmwareStatus?.releaseBuildNumber) ? firmwareStatus.releaseBuildNumber : null;
  const resumeLayout = arrival?.resumeTask === 'place-lights';
  const updateAvailable = arrival?.update.available === true;
  const updateRequired = arrival?.compatibility.state === 'update-required';
  // The release row is about the card's installed lights, even when Studio
  // has a different project draft open.
  const updateOptional = arrival?.update.optional === true || arrival?.installedPlaybackReady === true;
  const releaseHint = updateRequired
    ? 'An update is required for this card to work with Studio.'
    : updateAvailable && releaseBuild
      ? updateOptional
        ? `A newer card release is available. Your lights keep working on ${installedBuildLabel ?? 'this build'}. Update to ${releaseBuild} when convenient.`
        : `Card build ${releaseBuild} is available. Check this card to confirm compatibility.`
      : 'The software the card is running';

  // ── card name, edited in the row ────────────────────────────────────
  const homeName = useCardHomeName(cardLink);
  const [nameDraft, setNameDraft] = useState(null);
  const [nameState, setNameState] = useState({ busy: false, failure: '', notice: '' });
  const nameSettled = useRef(false);
  const startNameEdit = () => { nameSettled.current = false; setNameState({ busy: false, failure: '', notice: '' }); setNameDraft(homeName.ownName || (homeName.named ? homeName.title : '')); };
  const cancelNameEdit = () => { nameSettled.current = true; setNameDraft(null); };
  const commitNameEdit = async () => {
    if (nameSettled.current || nameDraft === null) return;
    nameSettled.current = true;
    const next = nameDraft.trim();
    setNameDraft(null);
    if (!next || next === homeName.title) return;
    setNameState({ busy: true, failure: '', notice: '' });
    const result = await saveCardHomeName({ link: cardLink, name: next, cloud: homeName.cloud });
    setNameState({ busy: false, failure: result.failure, notice: result.notice });
  };

  // ── light count, edited in the row ──────────────────────────────────
  const [countDraft, setCountDraft] = useState(String(count || ''));
  // Follow the project's count only while the owner is not mid-edit: a status
  // poll that re-reads the count must not wipe a number being typed.
  const lastCountRef = useRef(count);
  useEffect(() => {
    const previous = String(lastCountRef.current || '');
    lastCountRef.current = count;
    setCountDraft(draft => (draft === previous || draft === '' ? String(count || '') : draft));
  }, [count]);
  const draftNumber = Math.trunc(Number(countDraft));
  const draftValid = Number.isSafeInteger(draftNumber) && draftNumber >= 1;
  const countChanged = draftValid && draftNumber !== count;
  const canSetCount = Boolean(countEditor?.apply) && !countEditor?.busy;
  const nudge = delta => setCountDraft(String(Math.max(1, (draftValid ? draftNumber : count || 0) + delta)));
  const applyCount = () => { if (canSetCount && draftValid) countEditor.apply(draftNumber); };

  // ── colour order, tried on the strip right now ──────────────────────
  const [colorStatus, setColorStatus] = useState({ kind: '', text: '' });
  const colorSeq = useRef(0);
  const setColorOrder = order => {
    const colorOrder = String(order || '').toUpperCase();
    setStandaloneController(prev => ({ ...(prev || {}), led: { ...((prev || {}).led || {}), colorOrder } }));
    const directPush = cardLoadMethodForProtocol(typeof window !== 'undefined' ? window.location.protocol : 'https:').directPush;
    if (!directPush) {
      setColorStatus({ kind: '', text: `${colorOrder} set in Studio. Open the local Studio to try it on the strip.` });
      return;
    }
    const seq = ++colorSeq.current;
    setColorStatus({ kind: '', text: `Trying ${colorOrder} on the strip…` });
    // A slow card gets 4.5 s per step and one more try; a reply that was
    // lost is first checked against what the card now reports (sweep item
    // S4, todo/plans/false-failures.md). It used to fail after 2 s.
    const options = { ...cardConnectionOptionsFor(cardLink, cardHost), timeoutMs: 4500 };
    const tryOnce = async () => {
      const response = await pushLiveHardwareToCard({ colorOrder }, options);
      if (response?.ok !== true || !Number.isSafeInteger(response?.stateRevision)) throw new Error('no card acknowledgement');
      const readback = await readCardStatusEnvelope(options);
      if (!response.cardId || readback?.cardId !== response.cardId || readback?.led?.colorOrder !== colorOrder) throw new Error('readback mismatch');
    };
    tryOnce()
      .catch(async () => {
        if (seq !== colorSeq.current) return;
        await new Promise(resolve => setTimeout(resolve, 1500));
        const readback = await readCardStatusEnvelope(options).catch(() => null);
        if (readback?.led?.colorOrder === colorOrder) return;
        if (seq !== colorSeq.current) return;
        await tryOnce();
      })
      .then(() => {
        if (seq !== colorSeq.current) return;
        setColorStatus({ kind: 'ok', text: `${colorOrder} is on the strip. Check colors to confirm it; Save to card to keep it.` });
      })
      .catch(() => {
        if (seq !== colorSeq.current) return;
        setColorStatus({ kind: 'err', text: `${colorOrder} set in Studio, but the card did not answer.` });
      });
  };

  // ── strip colour: screen match (gamma) and white balance ────────────
  // The card turns screen colour into LED light when Screen is on (gamma
  // 2.2). Raw, a pale gold such as Ember's reads white on the strip. New
  // projects start on Screen; older ones keep Raw until switched here, so a
  // card that already holds them still matches. White balance trims a strip whose white leans green or blue. Both
  // save with Save to card, directly, with no light check.
  const gammaOn = led.outputGammaEnabled === true;
  const balance = {
    red: Number.isFinite(Number(led.calibration?.red)) ? Number(led.calibration.red) : 1,
    green: Number.isFinite(Number(led.calibration?.green)) ? Number(led.calibration.green) : 1,
    blue: Number.isFinite(Number(led.calibration?.blue)) ? Number(led.calibration.blue) : 1,
  };
  const balanceNeutral = balance.red === 1 && balance.green === 1 && balance.blue === 1;
  const [balanceOpen, setBalanceOpen] = useState(false);
  const [toneStatus, setToneStatus] = useState({ kind: '', text: '' });
  const toneSeq = useRef(0);
  const setGamma = on => {
    setStandaloneController(prev => ({
      ...(prev || {}),
      led: { ...((prev || {}).led || {}), outputGammaEnabled: on },
    }));
    setToneStatus({ kind: '', text: on
      ? 'Colours match the screen. Save to card to keep it.'
      : 'Raw colours: pale colours look white on the strip. Save to card to keep it.' });
  };
  const tryBalance = next => {
    const directPush = cardLoadMethodForProtocol(typeof window !== 'undefined' ? window.location.protocol : 'https:').directPush;
    if (!directPush || !(cardLink?.card?.id || cardLink?.readiness?.cardId)) return;
    const seq = ++toneSeq.current;
    const options = { ...cardConnectionOptionsFor(cardLink, cardHost), timeoutMs: 4500, autoDiscover: false };
    pushLiveHardwareToCard({ outputCalibration: next }, options)
      .then(response => {
        if (seq !== toneSeq.current) return;
        setToneStatus(response?.ok === true
          ? { kind: 'ok', text: 'On the strip now. Save to card to keep it.' }
          : { kind: 'err', text: 'Set in Studio, but the card did not show it.' });
      })
      .catch(() => { if (seq === toneSeq.current) setToneStatus({ kind: 'err', text: 'Set in Studio, but the card did not answer.' }); });
  };
  const setBalance = (channelName, percent) => {
    const value = Math.max(0.3, Math.min(1, Number(percent) / 100));
    const next = { ...balance, [channelName]: Math.round(value * 100) / 100 };
    setStandaloneController(prev => ({ ...(prev || {}), led: { ...((prev || {}).led || {}), calibration: next } }));
    // Live previews from Patterns and Pattern Lab use the same balance.
    writeStudioStripProfile(next);
    setToneStatus({ kind: '', text: 'Save to card to keep it.' });
    tryBalance(next);
  };
  const resetBalance = () => {
    const next = { red: 1, green: 1, blue: 1 };
    setStandaloneController(prev => ({ ...(prev || {}), led: { ...((prev || {}).led || {}), calibration: next } }));
    writeStudioStripProfile(next);
    setToneStatus({ kind: '', text: 'White balance reset. Save to card to keep it.' });
    tryBalance(next);
  };

  // ── power and brightness, in the row ────────────────────────────────
  const setSupplyAmps = value => {
    const amps = Number.parseFloat(value);
    if (!Number.isFinite(amps) || amps <= 0) return;
    setStandaloneController(prev => withPowerSupplySettings(prev, { ...readPowerSupplySettings(prev), psuAmps: amps }));
  };
  const setBrightness = value255 => {
    const limit = Math.max(0.05, Math.min(1, Number(value255) / 255));
    setStandaloneController(prev => ({ ...(prev || {}), led: { ...((prev || {}).led || {}), brightnessLimit: limit } }));
  };

  // A ceiling the card already holds is kept by every save (Adrian,
  // 2026-12-04). The row says so, and the owner can let the next save lift it.
  const ceilingCardId = String(cardLink?.card?.id || cardLink?.readiness?.cardId || '').trim();
  const heldCeiling = heldCardPowerCeiling(cardLink?.readiness);
  const [, setCeilingTick] = useState(0);
  const ceilingReleased = heldCeiling !== null && cardPowerCeilingReleased(ceilingCardId);
  const toggleCeilingRelease = () => {
    releaseCardPowerCeiling(ceilingCardId, !ceilingReleased);
    setCeilingTick(tick => tick + 1);
  };
  const formatCeiling = mA => `${Math.round(mA / 100) / 10} A`;

  const lastHealth = health?.last;
  const iconBtn = (label, onClick, icon) => (
    <button type="button" className="lw-ibtn" aria-label={label} title={label} disabled={health?.busy} onClick={onClick}>{icon}</button>
  );
  const healthActions = health && (
    <>
      {iconBtn('Verify hardware', health.verify, <Icon.Verify />)}
      {health.recover && iconBtn('Recover lights', health.recover, <Icon.Recover />)}
      {health.clear && iconBtn('Clear temporary setup', health.clear, <Icon.Clear />)}
    </>
  );

  // Outputs: one summary line; the four evidence lines and the wiring links
  // sit in a disclosure. A planned output that disagrees with what was
  // counted or configured opens it by itself (derived from the evidence, no
  // second store). <details> renders its children while closed, so nothing
  // inside may throw at render.
  const plannedList = [...(pinEvidence.plannedPins || [])];
  const outputsSummary = plannedList.length
    ? `${plannedList.length} ${plannedList.length === 1 ? 'output' : 'outputs'} · ${plannedList.map(formatGpio).join(', ')}`
    : 'No outputs planned';
  const outputsState = pinEvidence.hasMismatch ? 'Re-test planned wiring' : pinEvidence.wiringCheck;

  const artworkHref = '#screen=layout&mode=draw';
  const artworkAction = resumeLayout ? 'Resume Layout' : drawn ? 'Open Layout' : 'Draw';
  const releaseHref = updateAvailable ? '#screen=card&section=install&intent=update-card' : '#screen=card&section=install';
  const linkTo = href => event => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    go(href);
  };

  return (
    <section className="lw-mod lw-facts is-compact" data-testid="card-facts" aria-label="This card">
      <div className="lw-mod-head">
        <span className={`lw-led${pinEvidence.livePins !== null ? ' is-live' : ''}`} aria-hidden="true" />
        <span className="t">This card</span>
        <span className="m">ESP32-S3{installedBuildLabel && ` · ${developmentBuild ? 'build' : 'release'} ${installedBuildLabel}`}</span>
      </div>
      <div className="lw-facts-grid">
        <div className="lw-facts-col">
          {homeName.cardId && (
            <Row
              label="Name"
              hint={homeName.named ? '' : homeName.takesName ? 'Not named yet' : 'Saved in this browser'}
              testId="fact-card-name"
              action={nameDraft === null ? <button type="button" className="lw-ibtn" data-testid="fact-card-name-edit" aria-label="Rename card" title="Rename card" disabled={nameState.busy} onClick={startNameEdit}><Icon.Pencil /></button> : null}
              note={nameState.failure
                ? <p role="alert" className="hh lw-fact-note is-warn" data-testid="fact-card-name-failure">{nameState.failure}</p>
                : nameState.notice ? <p role="status" className="hh lw-fact-note" data-testid="fact-card-name-notice">{nameState.notice}</p> : null}
            >
              {nameDraft !== null ? (
                <input
                  className="lw-stepper-input lw-name-input"
                  data-testid="fact-card-name-input"
                  aria-label="Card name"
                  value={nameDraft}
                  maxLength={CARD_NAME_MAX_BYTES}
                  placeholder={homeName.title}
                  autoFocus
                  autoComplete="off"
                  onFocus={event => event.target.select()}
                  onChange={event => setNameDraft(event.target.value)}
                  onBlur={commitNameEdit}
                  onKeyDown={event => {
                    if (event.key === 'Enter') { event.preventDefault(); commitNameEdit(); }
                    else if (event.key === 'Escape') { event.preventDefault(); cancelNameEdit(); }
                  }}
                />
              ) : (
                <Readout dim={!homeName.named} testId="fact-card-name-value">{nameState.busy ? 'Saving…' : homeName.title}</Readout>
              )}
            </Row>
          )}
          <Row
            label={designCount ? 'Design lights' : 'Lights'}
            hint={pinEvidence.countHistoryUnknown ? 'Last counted: unknown'
              : pinEvidence.lastCount ? `Last counted: ${pinEvidence.lastCount.toLocaleString()}` : 'No count recorded'}
            testId="fact-lights"
            note={countEditor?.message ? <p role="status" className="hh lw-fact-note" data-testid="fact-lights-message">{countEditor.message}</p> : null}
          >
            {countEditor?.apply ? (
              <div className="lw-stepper" data-testid="fact-lights-stepper">
                <button type="button" className="lw-stepper-key lw-coarse-only" aria-label="One fewer light" disabled={!canSetCount} onClick={() => nudge(-1)}>−</button>
                <input
                  className="lw-stepper-input"
                  type="number"
                  inputMode="numeric"
                  min="1"
                  step="1"
                  aria-label="Light count"
                  value={countDraft}
                  disabled={!canSetCount}
                  onChange={event => setCountDraft(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); applyCount(); } }}
                />
                <button type="button" className="lw-stepper-key lw-coarse-only" aria-label="One more light" disabled={!canSetCount} onClick={() => nudge(1)}>+</button>
                {(countChanged || countEditor.busy) && (
                  <button type="button" className={countChanged ? 'btn primary lw-fact-act' : 'btn lw-fact-act'} data-testid="fact-lights-set" disabled={!canSetCount || !countChanged} onClick={applyCount}>
                {countEditor.saves ? (countEditor.busy ? 'Saving…' : 'Save to card') : (countEditor.busy ? 'Setting…' : 'Set')}
              </button>
                )}
              </div>
            ) : (
              <>
                <Readout dim={!designCount}>{designCount || 'No design count'}</Readout>
                <button type="button" className="lw-linkbtn" onClick={() => go(drawn ? '#screen=layout&mode=draw' : '#screen=discovery')}>Change count</button>
              </>
            )}
          </Row>
          <Row
            label="Color"
            hint={colorConfirmed ? 'Last confirmed on the strip' : 'Not confirmed. Try an order, then Check colors.'}
            hintTone={colorConfirmed ? '' : 'warn'}
            testId="fact-color-order"
            note={colorStatus.text ? <p role="status" className={`hh lw-fact-note${colorStatus.kind === 'err' ? ' is-warn' : ''}`} data-testid="fact-color-status">{colorStatus.text}</p> : null}
            action={<button type="button" className="lw-ibtn" aria-label="Check colors" title="Check colors" onClick={onCheckColors}><Icon.Colors /></button>}
          >
            <div className="lw-keys" role="group" aria-label="Color order" data-testid="fact-color-keys">
              {COLOR_ORDERS.map(order => (
                <button
                  key={order}
                  type="button"
                  className={`lw-key${(led.colorOrder || 'RGB') === order ? ' on' : ''}`}
                  aria-pressed={(led.colorOrder || 'RGB') === order}
                  onClick={() => setColorOrder(order)}
                >{order}</button>
              ))}
            </div>
          </Row>
          <Row
            label="Strip colour"
            hint={gammaOn ? (balanceNeutral ? 'Like the screen' : 'Like the screen, white balanced') : 'Raw: pale colours look white'}
            hintTone={gammaOn ? '' : 'warn'}
            testId="fact-strip-colour"
            action={<button type="button" className="lw-ibtn" aria-label="White balance" title="White balance" aria-expanded={balanceOpen} data-testid="fact-white-balance-toggle" onClick={() => setBalanceOpen(open => !open)}><Icon.Chevron /></button>}
            note={(
              <>
                {balanceOpen && (
                  <div className="lw-balance" role="group" aria-label="White balance" data-testid="fact-white-balance">
                    <p className="hh lw-fact-note">If white on the strip leans green or blue, lower that colour until it looks white.</p>
                    {[['red', 'Red'], ['green', 'Green'], ['blue', 'Blue']].map(([key, label]) => (
                      <label key={key} className="lw-balance-row">
                        <span className="lw-balance-name">{label}</span>
                        <input
                          className="lw-fader"
                          type="range"
                          min="30"
                          max="100"
                          step="1"
                          aria-label={`${label} balance`}
                          data-testid={`fact-balance-${key}`}
                          value={Math.round(balance[key] * 100)}
                          onChange={event => setBalance(key, event.target.value)}
                        />
                        <span className="lw-rv">{Math.round(balance[key] * 100)}%</span>
                      </label>
                    ))}
                    {!balanceNeutral && <button type="button" className="btn ghost-sm" data-testid="fact-balance-reset" onClick={resetBalance}>Reset</button>}
                  </div>
                )}
                {toneStatus.text && <p role="status" className={`hh lw-fact-note${toneStatus.kind === 'err' ? ' is-warn' : ''}`} data-testid="fact-strip-colour-status">{toneStatus.text}</p>}
              </>
            )}
          >
            <div className="lw-keys" role="group" aria-label="Strip colour" data-testid="fact-gamma-keys">
              <button type="button" className={`lw-key${gammaOn ? ' on' : ''}`} aria-pressed={gammaOn} title="The strip shows the colours you see on screen" onClick={() => setGamma(true)}>Screen</button>
              <button type="button" className={`lw-key${gammaOn ? '' : ' on'}`} aria-pressed={!gammaOn} title="Colours go to the strip unchanged; pale colours look white" onClick={() => setGamma(false)}>Raw</button>
            </div>
          </Row>
          <Row label="Outputs" testId="fact-outputs" block>
            <details className="lw-outputs" open={pinEvidence.hasMismatch}>
              <summary>
                <span className="lw-outputs-sum" title={`${outputsSummary} · ${outputsState}`}>
                  <span className="lw-outputs-pins">{outputsSummary}</span>
                  <span className={`hh${pinEvidence.hasMismatch ? ' is-warn' : ''}`}>{outputsState}</span>
                </span>
                <Icon.Chevron />
              </summary>
              <div className="lw-outputs-body">
                <WiringPinEvidence evidence={pinEvidence} />
                <div className="wiring-pin-actions">
                  <a className="btn" href={WIRING_DISCOVERY_LINK}>Change wiring</a>
                  <a className="btn" href="#screen=layout&mode=draw&panel=specs">Open Layout</a>
                  <WiringReplacementLinks slots={pinEvidence.replaceSlots} />
                </div>
              </div>
            </details>
          </Row>
          <Row label="Artwork" hint={resumeLayout ? (arrival.tasks.lights === 'verified' ? 'Lights verified' : 'Artwork in progress') : 'Optional'} testId="fact-artwork" last>
            <a className={`lw-rv lw-rv-link${drawn ? '' : ' is-dim'}`} href={artworkHref} title={artworkAction} onClick={linkTo(artworkHref)}>
              {drawn ? (strips.length === 1 ? '1 strip' : `${strips.length} strips`) : 'Not drawn'}
              <span className="lw-sr-only"> {artworkAction}</span>
              <Icon.Go />
            </a>
          </Row>
        </div>
        <div className="lw-facts-col">
          <Row
            label="Release"
            hint={releaseHint}
            hintTone={updateRequired ? 'warn' : ''}
            wrapHint={updateRequired}
            testId="fact-release"
            action={updateAvailable ? (
              <button
                type="button"
                className="btn lw-fact-act"
                data-testid={updateRequired ? 'setup-update-card-required' : 'setup-update-card'}
                onClick={() => go(releaseHref)}
              >Update card</button>
            ) : null}
          >
            {updateAvailable ? (
              <Readout dim={installedBuildLabel === null}>{installedBuildLabel ?? 'Unknown'}</Readout>
            ) : (
              <a className="lw-rv-link" href={releaseHref} data-testid="fact-release-open" title="Card software" onClick={linkTo(releaseHref)}>
                <Readout dim={installedBuildLabel === null}>{installedBuildLabel ?? 'Unknown'}</Readout>
                <span className="lw-sr-only"> Card software</span>
                <Icon.Go />
              </a>
            )}
          </Row>
          {pendingInstallationVerification && (
            <Row
              label="Saved looks"
              hint="Playback on the lights has yet to be checked."
              note={!pendingInstallationVerification.retained && <span className="hh lw-fact-note">This browser couldn’t save the reminder.</span>}
              testId="fact-post-update-verification"
              action={onReviewInstalledLooks ? <button type="button" className="btn lw-fact-act" onClick={onReviewInstalledLooks}>Review saved looks</button> : null}
            />
          )}
          <Row
            label="Power"
            hint={heldCeiling !== null
              ? `${powerRange ? `${describePowerDraw(powerRange)} ` : ''}This card holds its lights to ${formatCeiling(heldCeiling)}, and Save to card keeps that.`
              : powerRange
                ? `${describePowerDraw(powerRange)} Advice only; the card never dims for power.`
                : 'Advice only; the card never dims for power.'}
            testId="fact-power"
            note={heldCeiling !== null && (
              <p className="hh lw-fact-note" data-testid="fact-power-ceiling">
                {ceilingReleased
                  ? `The next Save to card removes the ${formatCeiling(heldCeiling)} limit. The card then asks for a light check. `
                  : `Limit: ${formatCeiling(heldCeiling)}. Keep it while the lights run from a computer's USB port. `}
                <button type="button" className="btn ghost-sm" data-testid="fact-power-ceiling-toggle" onClick={toggleCeilingRelease}>
                  {ceilingReleased ? 'Keep the limit' : 'Remove the limit on next save'}
                </button>
              </p>
            )}
          >
            <Readout dim={!powerRange} testId="fact-power-range">
              {powerRange ? formatSupplyRange(powerRange) : 'Count the lights first'}
            </Readout>
            <label className="lw-inline-field" title="Your supply, for reference only">
              <input
                className="lw-stepper-input"
                type="number"
                inputMode="decimal"
                min="0.5"
                step="0.5"
                aria-label="Power supply amps"
                value={powerSupply.psuAmps}
                onChange={event => setSupplyAmps(event.target.value)}
              />
              <span className="lw-unit">A</span>
            </label>
          </Row>
          <Row label="Brightness" hint="Max firmware output for sellable pieces" testId="fact-brightness"
               note={<p className="hh lw-fact-note" data-testid="fact-brightness-usb">Running the lights from a computer's USB port? Keep brightness low, around 30% or less.</p>}>
            <input
              className="lw-fader"
              type="range"
              min="32"
              max="255"
              step="1"
              aria-label="Brightness limit"
              value={brightness255}
              onChange={event => setBrightness(event.target.value)}
            />
            <Readout>{brightness255}</Readout>
          </Row>
          {health ? (
            <div className="lw-fact is-last lw-fact-health" data-testid="card-checks-recovery">
              <span className="kk">Health</span>
              {/* The remembered result stands in for the live message once
                  that has gone; right after a check the live message is
                  the fuller of the two and the memory line yields. */}
              {!health.message && (!health.setup || lastHealth?.message) ? (
                <span className="hh is-long" data-testid="card-checks-last">
                  {lastHealth?.message
                    ? `${health.setup ? 'Last check: ' : ''}${lastHealth.status === 'error' ? 'Failed' : 'Verified'} ${formatWhen(lastHealth.at)} · ${lastHealth.message}`
                    : 'Not checked yet. Reads the card and reports what it says.'}
                </span>
              ) : <span className="hh" />}
              <div className="lw-fact-v">
                {health.setup ? (
                  <button type="button" className="btn lw-fact-act" onClick={health.setup}>Continue setup</button>
                ) : healthActions}
              </div>
              {health.note && <p role="status" className={`hh lw-fact-note${health.setup ? '' : ' is-warn'}`}>{health.note}</p>}
              {health.message && <p role={health.messageRole || 'status'} className="hh lw-fact-note" data-testid="card-checks-message">{health.message}</p>}
              {crashLine && <p className="hh lw-fact-note" data-testid="card-crash-line">Last crash: {crashLine}</p>}
              {crashDetails && <CopyCrashDetails text={crashDetails} />}
              {health.setup && (
                <details className="lw-fact-checks" data-testid="blank-card-checks">
                  <summary>Checks &amp; recovery</summary>
                  <p>Finish setup before checking the lights. You can still try recovery here.</p>
                  <div className="lw-fact-v">{healthActions}</div>
                </details>
              )}
            </div>
          ) : (
            // A known card that is only slow or being re-read is not
            // disconnected; saying so made owners reconnect a healthy card.
            ['revalidating', 'reconnecting', 'reconnecting-bridge'].includes(cardLink?.state) && (cardLink?.card?.id || cardLink?.expectedCard?.id) ? (
              <Row label="Health" hint={cardLink.state === 'revalidating' ? 'Studio is re-reading the card' : 'Studio is reaching the card again by itself'} testId="fact-health-checking" last>
                <Readout dim>{cardLink.state === 'revalidating' ? 'Checking…' : 'Reconnecting…'}</Readout>
              </Row>
            ) : (
            <Row label="Health" hint="Connect the card to read it" testId="fact-health-offline" last>
              <Readout dim>Not connected</Readout>
            </Row>
            )
          )}
        </div>
      </div>
    </section>
  );
}
