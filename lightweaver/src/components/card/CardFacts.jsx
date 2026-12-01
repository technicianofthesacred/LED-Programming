import React, { useEffect, useRef, useState } from 'react';
import { WIRING_DISCOVERY_LINK, WiringPinEvidence, WiringReplacementLinks, wiringPinEvidence } from './WiringPinEvidence.jsx';
import { isUncountedHeadroomCount } from '../../lib/discoveryCommit.js';
import { designPixelTotal } from '../../lib/designCapacity.js';
import { useProject } from '../../state/ProjectContext.jsx';
import { pushLiveHardwareToCard } from '../../lib/cardLiveControl.js';
import { readCardStatusEnvelope } from '../../lib/cardPushClient.js';
import { cardConnectionOptionsFor, cardLoadMethodForProtocol } from '../../lib/cardConnection.js';
import { isCardTransportConnected } from '../../lib/cardConnectionFlow.js';
import { readPowerSupplySettings, withPowerSupplySettings } from '../../lib/powerSupplySettings.js';
import { readCardCommissioningVerification } from '../../lib/cardInstallGate.js';
import { cardCrashLine, formatCardCrashDetails, parseCardCrashReport } from '../../lib/cardCrashReport.js';
import { isDevelopmentFirmwareBuildId } from '../../lib/footerFirmwareStatus.js';

// Card Home's facts: the numbers an owner changes at any moment, without
// walking a ladder. One module, two columns, and the common edits happen
// right in the row (surveyed 2026-09-11, round 7):
//   light count       −/+/type, then Set: the same write Setup's "Use this
//                     count" makes (project parts + the card, then warm
//                     white so the owner can see the count), supplied by
//                     SetupScreen as `countEditor`
//   colour order      RGB/GRB/BRG keys, tried on the strip right now
//                     (pushLiveHardwareToCard, read back from the exact
//                     card); "Check colors" is still the two-question
//                     confirmation (StripColorOrderCheck in the Hardware fold)
//   power limit       supply amps typed in the row; the card caps itself at
//                     80% (withPowerSupplySettings, the same writer as Wire)
//   brightness limit  a fader in the row (led.brightnessLimit)
//   outputs / pins    Installer for a re-test, Layout for planned wiring
//   artwork placement Layout → Draw, optional
//   card release      the update screen
//   health            Verified blank cards continue setup; configured cards
//                     keep Verify hardware / Recover lights and last result
// Nothing here writes a project to the card; the install control stays the
// one writer. Live colour previews are ephemeral until Save to card.

const COLOR_ORDERS = ['RGB', 'GRB', 'BRG'];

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

function Row({ label, hint, hintTone, children, testId, last, note }) {
  return (
    <div className={`lw-fact${last ? ' is-last' : ''}`} data-testid={testId}>
      <div className="lw-fact-k">
        <span className="kk">{label}</span>
        {hint && <span className={`hh${hintTone ? ` is-${hintTone}` : ''}`}>{hint}</span>}
        {note}
      </div>
      <div className="lw-fact-v">{children}</div>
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

function installedPowerLimit(link) {
  const status = link?.readiness;
  if (!isCardTransportConnected(link) || !status?.cardId || status.cardId !== link.card?.id
    || (link.expectedCard?.id && status.cardId !== link.expectedCard.id)
    || !status.bootId || status.bootId !== link.validatedBootId
    || status.knownGoodProject !== true || status.provisionalSetup === true) return null;
  const limit = status.maxMilliamps ?? status.led?.maxMilliamps;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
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
  const powerLimit = Number.isFinite(Number(led.maxMilliamps)) && Number(led.maxMilliamps) > 0 ? Math.round(Number(led.maxMilliamps)) : 0;
  const onCardLimit = installedPowerLimit(cardLink);
  const powerSupply = readPowerSupplySettings(standaloneController);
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

  const lastHealth = health?.last;
  const healthActions = health && (
    <>
      <button type="button" className="btn" disabled={health.busy} onClick={health.verify}>Verify hardware</button>
      {health.recover && <button type="button" className="btn" disabled={health.busy} onClick={health.recover}>Recover lights</button>}
      {health.clear && <button type="button" className="btn" disabled={health.busy} onClick={health.clear}>Clear temporary setup</button>}
    </>
  );

  return (
    <section className="lw-mod lw-facts" data-testid="card-facts" aria-label="This card">
      <div className="lw-mod-head">
        <span className={`lw-led${pinEvidence.livePins !== null ? ' is-live' : ''}`} aria-hidden="true" />
        <span className="t">This card</span>
        <span className="m">ESP32-S3{installedBuildLabel && ` · ${developmentBuild ? 'build' : 'release'} ${installedBuildLabel}`}</span>
      </div>
      <div className="lw-facts-grid">
        <div className="lw-facts-col">
          <Row label="Outputs" testId="fact-outputs" note={<WiringPinEvidence evidence={pinEvidence} />}>
            <div className="wiring-pin-actions">
              <a className="btn" href={WIRING_DISCOVERY_LINK}>Change wiring</a>
              <a className="btn" href="#screen=layout&mode=draw&panel=specs">Open Layout</a>
              <WiringReplacementLinks slots={pinEvidence.replaceSlots} />
            </div>
          </Row>
          <Row
            label={designCount ? 'Design lights' : 'Light count'}
            hint={pinEvidence.countHistoryUnknown ? 'Last counted: unknown'
              : pinEvidence.lastCount ? `Last counted: ${pinEvidence.lastCount.toLocaleString()}` : 'No count recorded'}
            testId="fact-lights"
            note={countEditor?.message ? <p role="status" className="hh" data-testid="fact-lights-message">{countEditor.message}</p> : null}
          >
            {countEditor?.apply ? (
              <div className="lw-stepper" data-testid="fact-lights-stepper">
                <button type="button" className="btn lw-stepper-key" aria-label="One fewer light" disabled={!canSetCount} onClick={() => nudge(-1)}>−</button>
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
                <button type="button" className="btn lw-stepper-key" aria-label="One more light" disabled={!canSetCount} onClick={() => nudge(1)}>+</button>
                <button type="button" className={countChanged ? 'btn primary' : 'btn'} data-testid="fact-lights-set" disabled={!canSetCount || !countChanged} onClick={applyCount}>
                  {countEditor.saves ? (countEditor.busy ? 'Saving…' : 'Save to card') : (countEditor.busy ? 'Setting…' : 'Set')}
                </button>
              </div>
            ) : (
              <>
                <Readout dim={!designCount}>{designCount || 'No design count'}</Readout>
                <button type="button" className="btn" onClick={() => go(drawn ? '#screen=layout&mode=draw' : '#screen=discovery')}>Change count</button>
              </>
            )}
          </Row>
          <Row
            label="Color order"
            hint={colorConfirmed ? 'Last confirmed on the strip' : 'Not confirmed. Try an order, then Check colors.'}
            hintTone={colorConfirmed ? '' : 'warn'}
            testId="fact-color-order"
            note={colorStatus.text ? <p role="status" className={`hh${colorStatus.kind === 'err' ? ' is-warn' : ''}`} data-testid="fact-color-status">{colorStatus.text}</p> : null}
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
            <button type="button" className="btn" onClick={onCheckColors}>Check colors</button>
          </Row>
          <Row label="Artwork placement" hint={resumeLayout ? (arrival.tasks.lights === 'verified' ? 'Lights verified' : 'Artwork in progress') : 'Optional'} testId="fact-artwork" last>
            <Readout dim={!drawn}>{drawn ? (strips.length === 1 ? '1 strip' : `${strips.length} strips`) : 'Not drawn'}</Readout>
            <button type="button" className="btn" onClick={() => go('#screen=layout&mode=draw')}>{resumeLayout ? 'Resume Layout' : drawn ? 'Open Layout' : 'Draw'}</button>
          </Row>
        </div>
        <div className="lw-facts-col">
          <Row label="Card release" hint={releaseHint} hintTone={updateRequired ? 'warn' : ''} testId="fact-release">
            <Readout dim={installedBuildLabel === null}>{installedBuildLabel ?? 'Unknown'}</Readout>
            <button
              type="button"
              className="btn"
              data-testid={updateRequired ? 'setup-update-card-required' : updateAvailable ? 'setup-update-card' : 'fact-release-open'}
              onClick={() => go(updateAvailable
                ? '#screen=card&section=install&intent=update-card'
                : '#screen=card&section=install')}
            >
              {updateAvailable ? 'Update card' : 'Card software'}
            </button>
          </Row>
          {pendingInstallationVerification && (
            <Row
              label="Saved looks after update"
              hint="Playback on the lights has yet to be checked."
              note={!pendingInstallationVerification.retained && <span className="hh">This browser couldn’t save the reminder.</span>}
              testId="fact-post-update-verification"
            >
              {onReviewInstalledLooks && <button type="button" className="btn" onClick={onReviewInstalledLooks}>Review saved looks</button>}
            </Row>
          )}
          <Row
            label="Project limit"
            hint="80% of supply. Applies when saved to card."
            testId="fact-power"
            note={onCardLimit !== null && onCardLimit !== powerLimit && (
              <span className="hh" data-testid="fact-card-power-limit">On card: {onCardLimit} mA</span>
            )}
          >
            <label className="lw-inline-field">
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
            <Readout dim={!powerLimit} testId="fact-power-limit">{powerLimit ? `${powerLimit} mA` : 'Not set'}</Readout>
          </Row>
          <Row label="Brightness limit" hint="Max firmware output for sellable pieces" testId="fact-brightness">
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
              <div className="lw-fact-k">
                <span className="kk">Health</span>
                {/* The remembered result stands in for the live message once
                    that has gone; right after a check the live message is
                    the fuller of the two and the memory line yields. */}
                {!health.message && (!health.setup || lastHealth?.message) && (
                  <span className="hh" data-testid="card-checks-last">
                    {lastHealth?.message
                      ? `${health.setup ? 'Last check: ' : ''}${lastHealth.status === 'error' ? 'Failed' : 'Verified'} ${formatWhen(lastHealth.at)} · ${lastHealth.message}`
                      : 'Not checked yet. Reads the card and reports what it says.'}
                  </span>
                )}
                {health.note && <p role="status" className={`hh${health.setup ? '' : ' is-warn'}`}>{health.note}</p>}
                {health.message && <p role={health.messageRole || 'status'} className="hh" data-testid="card-checks-message">{health.message}</p>}
                {crashLine && <p className="hh" data-testid="card-crash-line">Last crash: {crashLine}</p>}
                {crashDetails && <CopyCrashDetails text={crashDetails} />}
              </div>
              <div className="lw-fact-v">
                {health.setup ? (
                  <button type="button" className="btn" onClick={health.setup}>Continue setup</button>
                ) : healthActions}
              </div>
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
