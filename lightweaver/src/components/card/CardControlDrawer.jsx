import React, { useEffect, useRef, useState } from 'react';
import { CardLoadingStatus } from './CardLoadingStatus.jsx';
import { ClientPlayerLink } from './ClientPlayerLink.jsx';
import { readCardPatternsFromCard, readCardZonesFromCard, pushLivePreviewToCard, readBackLivePreview } from '../../lib/cardLiveControl.js';
import {
  applyCustomerControlAcknowledgement,
  beginCustomerControl,
  createCardCustomerControls,
  normalizeCardCustomerControls,
} from '../../lib/cardCustomerControls.js';
import { deriveCardSessionView } from '../../lib/cardSessionView.js';
import { isUncertainCardWriteFailure } from '../../lib/cardTransientFailure.js';
import { deriveCardLifecycle } from '../../lib/cardLifecycle.js';
import { retryWhileTransient } from '../../lib/cardTransientFailure.js';

function percent(value) {
  return Math.round(Number(value || 0) * 100);
}

export function CardControlDrawer({ open, link, lifecycle = null, host, onClose, onAdvanced, onReconnect, onManageCards }) {
  const panelRef = useRef(null);
  const restoreFocusRef = useRef(null);
  const cardContextGeneration = useRef(0);
  const renderedReadContextKey = useRef('');
  const [controls, setControls] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const readContextKey = JSON.stringify([
    link?.state || '', host || '', link?.transport || '', link?.card?.id || '', link?.expectedCard?.id || '',
    link?.card?.firmwareVersion || '', link?.card?.buildId || '',
    link?.readiness?.cardId || '', link?.readiness?.bootId || link?.validatedBootId || '',
    link?.readiness?.projectId || '', link?.readiness?.projectRevision ?? '',
    link?.readiness?.currentPatternId || '', link?.readiness?.playlist?.entryIndex ?? '', link?.readiness?.playlist?.playing ?? '',
    link?.readiness?.projectFingerprint || '', link?.readiness?.operationGeneration ?? link?.operationGeneration ?? '',
  ]);
  renderedReadContextKey.current = readContextKey;

  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current = document.activeElement;
    const timer = window.setTimeout(() => panelRef.current?.focus(), 0);
    return () => { window.clearTimeout(timer); restoreFocusRef.current?.focus?.(); };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    const contextGeneration = ++cardContextGeneration.current;
    const contextIsCurrent = () => active && cardContextGeneration.current === contextGeneration
      && renderedReadContextKey.current === readContextKey;
    setControls(null);
    setLoadError('');
    // Both are pure reads, so opening the drawer on a card that is still
    // starting is waited out rather than reported. The Try again button below
    // did exactly this — but only when the owner pressed it, which meant the
    // first thing they saw on opening the controls was a failure about a
    // moment that had already passed.
    retryWhileTransient(() => {
      if (!contextIsCurrent()) throw Object.assign(new Error('Card session changed during control read.'), { reason: 'superseded' });
      return Promise.all([
        readCardZonesFromCard({ host, transport: link.transport, expectedCardId: link.card?.id || '', timeoutMs: 1800 }),
        readCardPatternsFromCard({ host, transport: link.transport, expectedCardId: link.card?.id || '', timeoutMs: 1800 }),
      ]);
    }, { attempts: 3, delayMs: 400 }).then(([zones, patterns]) => {
      if (!contextIsCurrent()) return;
      setControls({ ...createCardCustomerControls(normalizeCardCustomerControls(zones, patterns)), readContextKey });
    }).catch(error => {
      if (contextIsCurrent()) setLoadError(error?.message || 'Studio could not read the card controls.');
    });
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'Tab' && panelRef.current) {
        const focusable = [...panelRef.current.querySelectorAll('button:not(:disabled), select:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')];
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const focusIsOutside = !panelRef.current.contains(document.activeElement);
        if (focusIsOutside || document.activeElement === panelRef.current) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      active = false;
      if (cardContextGeneration.current === contextGeneration) cardContextGeneration.current += 1;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [host, link.card?.id, link.transport, onClose, open, readContextKey, reloadKey]);

  if (!open) return null;
  const view = controls?.readContextKey === readContextKey ? controls.view : null;
  // The lifecycle is the one status authority; the app shell always passes
  // it, and a bare render derives the same diagnosis from the link.
  // connectionLabel, not label: this line answers "Card connection", and
  // `label` is the footer chip's errand text, so a drifted card's drawer used
  // to answer that question with "Save to card". See CONNECTION_LABELS in
  // cardLifecycle.js. `connected` is now true for every command-ready card
  // rather than only an exactly-matching one, which is what the word means.
  const cardLifecycle = lifecycle || deriveCardLifecycle({ link: link || {} });
  const connectionStatus = cardLifecycle.connectionLabel || cardLifecycle.label;
  const connected = connectionStatus === 'Connected';
  const session = deriveCardSessionView({ link, lifecycle: cardLifecycle });
  const safeControlsReady = session.capabilities.installedControl;
  const mutationDisabled = !safeControlsReady || Boolean(controls?.failure) || Boolean(controls?.pending) || !controls?.view
    || controls.readContextKey !== readContextKey;
  const activePattern = view?.patterns.find(pattern => pattern.id === view.activePatternId);
  const customControls = activePattern?.controls && Object.values(activePattern.controls).some(Boolean)
    ? activePattern.controls
    : null;
  const runControl = patch => {
    if (!controls?.view || mutationDisabled) return;
    const commandGeneration = cardContextGeneration.current;
    const commandContextKey = readContextKey;
    const commandIsCurrent = () => cardContextGeneration.current === commandGeneration
      && renderedReadContextKey.current === commandContextKey;
    const optimistic = beginCustomerControl(controls, patch);
    setControls(optimistic);
    const look = {
      ...optimistic.view.look,
      blackout: optimistic.view.blackout,
      ...(patch.patternId ? { syncZones: true } : {}),
    };
    // Setting THIS pattern, THIS brightness, means the same thing twice, so a
    // card that is still starting is waited out rather than reported. The
    // Retry button below stays for a settled refusal — but the owner should
    // never be handed it for a moment that was going to pass anyway.
    //
    // A reply lost AFTER the card applied the command is the one case where
    // "the same thing twice" is a second real command. Before any retry the
    // card is read back; a pattern change the card already shows is settled
    // by that read (brightness and colour patches come back in the card's
    // own units and are not read-verifiable, so those still retry).
    const controlOptions = {
      host,
      expectedCardId: link.card?.id || '',
      preferBridge: link.transport === 'bridge',
      latestOnly: false,
      autoDiscover: false,
      revision: optimistic.command.id,
      exactCardPatternId: look.patternId,
      expectedControlPatch: patch,
      installedControlPatch: true,
    };
    Promise.resolve().then(async () => {
      if (!commandIsCurrent()) throw Object.assign(new Error('Card session changed during control.'), { reason: 'superseded' });
      try { return await pushLivePreviewToCard(look, controlOptions); }
      catch (error) {
        if (!isUncertainCardWriteFailure(error)) throw error;
        let settled = null;
        try { if (commandIsCurrent()) settled = await readBackLivePreview(look, { ...controlOptions, timeoutMs: 1200 }); } catch { /* Keep the uncertainty visible. */ }
        if (settled) return settled;
        throw new Error('Result not confirmed. Refresh the card controls before making another change.');
      }
    }).then(response => {
      if (commandIsCurrent()) setControls(current => current ? applyCustomerControlAcknowledgement(current, optimistic.command.id, response) : current);
    }).catch(error => {
      if (commandIsCurrent()) setControls(current => current ? applyCustomerControlAcknowledgement(current, optimistic.command.id, error) : current);
    });
  };
  const cyclePattern = direction => {
    if (!view?.patterns?.length) return;
    const current = Math.max(0, view.patterns.findIndex(pattern => pattern.id === view.activePatternId));
    const index = (current + direction + view.patterns.length) % view.patterns.length;
    runControl({ patternId: view.patterns[index].id });
  };

  return (
    <div className="card-control-layer" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <aside
        id="card-control-drawer"
        className="card-control-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${link.card?.name || 'Lightweaver'} controls`}
        ref={panelRef}
        tabIndex={-1}
      >
        <header className="card-control-head">
          <div>
            <p>{connected ? 'Connected card' : 'Card connection'}</p>
            <h2>{link.card?.name || 'Lightweaver'}</h2>
            <span>{connected ? (link.state === 'connected-bridge' ? 'Connected through card page' : 'Connected on local network') : connectionStatus}</span>
          </div>
          <div className="card-control-head-actions">
            <button type="button" className="card-connection-close" onClick={onClose} aria-label="Close card controls">×</button>
            {onManageCards && <button className="btn" type="button" disabled={Boolean(controls?.pending)} onClick={onManageCards}>Manage cards</button>}
          </div>
        </header>

        {!safeControlsReady ? <div className="card-control-error" role="status"><p>Card controls are paused until this exact card and installed project are verified.</p><button type="button" className="btn" onClick={onReconnect}>Reconnect</button></div> : null}

        {loadError ? <div className="card-control-error" role="alert"><p>{loadError}</p><button type="button" className="btn" onClick={() => setReloadKey(key => key + 1)}>Try again</button></div> : null}
        <CardLoadingStatus className="card-control-loading">{!view && !loadError ? 'Reading the card controls…' : ''}</CardLoadingStatus>
        {view ? <div className="card-control-body">
          <section aria-labelledby="card-pattern-heading">
            <h3 id="card-pattern-heading">Pattern on the card</h3>
            <p>Changes the running lights; does not save your draft. Selecting a pattern stops the current playlist. Brightness keeps the playlist running.</p>
            <div className="card-pattern-select">
              <button type="button" onClick={() => cyclePattern(-1)} disabled={mutationDisabled} aria-label="Previous pattern">Previous</button>
              <select aria-label="Pattern" data-testid="card-control-pattern" value={view.unsavedPatternId ? '' : view.activePatternId} disabled={mutationDisabled} onChange={event => { if (event.target.value) runControl({ patternId: event.target.value }); }}>
                {view.unsavedPatternId && <option value="">{view.unsavedPatternLabel} · playing now, not saved</option>}
                {view.patterns.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
              </select>
              <button type="button" onClick={() => cyclePattern(1)} disabled={mutationDisabled} aria-label="Next pattern">Next</button>
            </div>
          </section>

          <section className="card-control-sliders" aria-label="Pattern controls">
            <label>Brightness <output>{percent(view.look.brightness)}%</output><input aria-label="Brightness" type="range" min="0" max="100" value={percent(view.look.brightness)} disabled={mutationDisabled} onChange={event => runControl({ brightness: Number(event.target.value) / 100 })} /></label>
            <label>Speed <output>{view.look.speed.toFixed(2)}×</output><input aria-label="Speed" type="range" min="0.05" max="3" step="0.05" value={view.look.speed} disabled={mutationDisabled} onChange={event => runControl({ speed: Number(event.target.value) })} /></label>
            <label>Hue shift <output>{view.look.hueShift}</output><input aria-label="Hue shift" type="range" min="-128" max="128" value={view.look.hueShift} disabled={mutationDisabled} onChange={event => runControl({ hueShift: Number(event.target.value) })} /></label>
          </section>

          {customControls ? <section className="card-control-custom" aria-labelledby="card-custom-heading">
            <h3 id="card-custom-heading">Custom color</h3>
            {customControls.customColor ? <>
              <label>Hue <output>{view.look.customHue}</output><input aria-label="Custom hue" type="range" min="0" max="255" value={view.look.customHue} disabled={mutationDisabled} onChange={event => runControl({ customHue: Number(event.target.value) })} /></label>
              <label>Saturation <output>{view.look.customSaturation}</output><input aria-label="Custom saturation" type="range" min="0" max="255" value={view.look.customSaturation} disabled={mutationDisabled} onChange={event => runControl({ customSaturation: Number(event.target.value) })} /></label>
            </> : null}
            {customControls.breathe ? <label className="card-control-toggle"><input aria-label="Breathe" type="checkbox" checked={view.look.customBreathe} disabled={mutationDisabled} onChange={event => runControl({ customBreathe: event.target.checked })} /> Breathe</label> : null}
            {customControls.drift ? <>
              <label className="card-control-toggle"><input aria-label="Drift" type="checkbox" checked={view.look.customDrift} disabled={mutationDisabled} onChange={event => runControl({ customDrift: event.target.checked })} /> Drift</label>
              <div className="card-palette-presets" aria-label="Color palettes">
                <button type="button" aria-label="Warm palette" disabled={mutationDisabled} onClick={() => runControl({ customHue: 22, customSaturation: 230, customDrift: true, driftHueMin: 0, driftHueMax: 60 })}>Warm</button>
                <button type="button" aria-label="Cool palette" disabled={mutationDisabled} onClick={() => runControl({ customHue: 158, customSaturation: 220, customDrift: true, driftHueMin: 130, driftHueMax: 200 })}>Cool</button>
                <button type="button" aria-label="Rainbow palette" disabled={mutationDisabled} onClick={() => runControl({ customSaturation: 230, customDrift: true, driftHueMin: 0, driftHueMax: 255 })}>Rainbow</button>
              </div>
            </> : null}
          </section> : null}

          {controls.failure ? <div className="card-control-error" role="alert"><p>{controls.failure.message}</p><button type="button" className="btn" onClick={() => setReloadKey(key => key + 1)}>Refresh card controls</button></div> : null}
          {activePattern?.savedControlsRevision && <section aria-label="Saved pattern settings"><h3>Saved pattern settings</h3><p>{Object.entries(activePattern.savedControls || {}).map(([key, value]) => key === 'brightness' ? `Brightness ${Math.round(value * 100)}%` : key === 'speed' ? `Speed ${value}×` : `Hue shift ${value}`).join(' · ') || 'Original pattern settings'}</p><button type="button" className="btn" disabled={mutationDisabled} onClick={() => setReloadKey(key => key + 1)}>Refresh saved settings</button></section>}
          {safeControlsReady && <ClientPlayerLink disabled={mutationDisabled} host={host} cardId={link.card?.id} name={link.card?.name} />}
          <footer className="card-control-actions">
            <button type="button" className="btn" disabled={mutationDisabled} onClick={() => onAdvanced(activePattern)}>Advanced editing</button>
            <button type="button" className={view.blackout ? 'btn primary' : 'btn'} aria-pressed={view.blackout} onClick={() => runControl({ blackout: !view.blackout })} disabled={mutationDisabled}>{view.blackout ? 'Restore' : 'Blackout'}</button>
          </footer>
        </div> : null}
      </aside>
    </div>
  );
}
