import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { schematicStripColor } from '../shared/gpioColors.js';
import { usePointerDrag } from './usePointerDrag.js';
import { wiringTints } from './layerTints.js';
import { hasArtworkPaths, pathEntryForId, unplacedStripIds } from '../../../lib/cardPlaceholderStrip.js';
import { nearestArtworkLine } from './nearestLine.js';
import { DensitySelect } from './LayerOptions.jsx';
import { useProject } from '../../../state/ProjectContext.jsx';
import { useCardStatus } from '../../../hooks/useCardStatus.js';
import { wiringMarkerPhysicalFrame } from '../../../lib/wiringMarker.js';
import { claimLiveStream, releaseLiveStream, useLiveFrameStream, useLiveStreamOwner } from '../hooks/useLiveFrameStream.js';

// The Wiring mode of the Layers panel: the physical truth, one group per GPIO
// pin, strips in the order they are wired. Everything here is a fact about the
// hardware (pin, order, direction, pixel count) and is the same in every
// arrangement. Arrange mode never changes any of it.
//
// - Drag a strip up or down inside its pin to change the wire order, or onto
//   another pin (or a free pin) to move it there.
// - Click a pixel count and type. Enter, or Tab, goes to the next strip; Shift
//   with either goes back. The pixel fields are the only tab stops in the list.
// - Lock wiring freezes all of it once it is right.

const Icon = {
  // An output: a plug with two pins. It stands in for the words, the number is in the tab beside it.
  output: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 1.500v3.500M10.5 1.500v3.500M3.500 5h9v2.500a4.500 4.500 0 0 1-9 0zM8 12v2.500"/></svg>,
  flip: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.5h10m-2.5-2.5 2.5 2.5-2.5 2.5M13.5 10.5h-10m2.5-2.5-2.5 2.5 2.5 2.5"/></svg>,
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
};

// A message that clears itself after a few seconds.
export function useTimedMessage(ms = 4000) {
  const [message, setMessage] = useState('');
  const timer = useRef(null);
  useEffect(() => () => { clearTimeout(timer.current); }, []);
  const show = useCallback(text => {
    clearTimeout(timer.current);
    setMessage(text || '');
    if (text) timer.current = setTimeout(() => setMessage(''), ms);
  }, [ms]);
  return [message, show];
}

// Renames in place. Used by both modes.
export function NameField({ value, label, onCommit, onDone }) {
  const [draft, setDraft] = useState(value);
  const ref = useRef(null);
  useEffect(() => { ref.current?.select(); }, []);
  const finish = save => {
    const clean = draft.trim();
    if (save && clean && clean !== value) onCommit(clean);
    onDone();
  };
  return <input ref={ref} className="lyr-name-field" value={draft} aria-label={label}
    onChange={event => setDraft(event.target.value)}
    onBlur={() => finish(true)}
    onClick={event => event.stopPropagation()}
    onDoubleClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    }}/>;
}

// "N LEDs" with the total as an editable field, shared by both footers.
// `onError` gets the message when the total cannot be set.
const LIVE_ICON = <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="2"/><path d="M7.500 7.500a6 6 0 0 0 0 9M16.500 7.500a6 6 0 0 1 0 9"/></svg>;

// The Live switch lives in the Layout toolbar, beside Light and LEDs. Each panel
// keeps its own stream state and renders this into the slot LayoutScreen offers.
// Why a stream that was wanted is not reaching the strip, or '' while it is
// fine. A stream that died after starting ends 'restored' with its error kept.
export function liveStreamProblem(live) {
  const failed = live?.state === 'error' || live?.state === 'superseded' || (live?.state === 'restored' && live?.error);
  if (!failed) return '';
  return String(live.error?.message || 'The card did not take the live frames').replace(/\.$/, '');
}

export function LiveSwitch({ slot, phone = false, testId, on, sending = false, problem = '', disabled, title, onToggle }) {
  if (!slot) return null;
  return createPortal(
    <button type="button" className={`tb-btn la-live-btn${on ? ' active' : ''}${problem ? ' is-problem' : ''}`} data-testid={testId}
            data-live-state={problem ? 'problem' : sending ? 'sending' : on ? 'starting' : 'off'}
            aria-pressed={on} aria-label={phone ? 'Live' : undefined} title={title}
            disabled={disabled} onClick={onToggle}>
      {LIVE_ICON}{!phone && 'Live'}{(sending || problem) && <span className="la-live-dot" aria-hidden="true"/>}
    </button>,
    slot,
  );
}

export function LedTotal({ state, testId, wrapTestId, onError }) {
  const total = (state.strips || []).reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
  // null while not being edited, so it shows the live total.
  const [draft, setDraft] = useState(null);
  const escaped = useRef(false);
  const commit = raw => {
    setDraft(null);
    if (String(raw).trim() === String(total)) return;
    const result = state.setTotalLedCount?.(Number(raw));
    if (result && result.ok === false) onError(result.error || 'That total could not be set.');
  };
  return (
    <span className="lyr-foot-count" data-testid={wrapTestId} title="Every LED in the project">
      <input type="number" className="lyr-foot-leds" data-testid={testId} aria-label="Total LEDs in the project"
             title="Type the total LEDs in the project. They are shared out by strip length."
             min={1} step={1} inputMode="numeric" value={draft ?? String(total)}
             onFocus={event => event.target.select()}
             onChange={event => setDraft(event.target.value)}
             onBlur={event => { if (escaped.current) { escaped.current = false; return; } if (draft !== null) commit(event.target.value); }}
             onKeyDown={event => {
               event.stopPropagation();
               if (event.key === 'Enter') { event.preventDefault(); if (draft !== null) commit(event.currentTarget.value); }
               if (event.key === 'Escape') { event.preventDefault(); escaped.current = true; setDraft(null); event.currentTarget.blur(); }
             }}/>
      LEDs
    </span>
  );
}

// The pixel count of one strip, typed straight into the row.
function PixelField({ strip, locked, onCommit, onStep }) {
  const [draft, setDraft] = useState(null);
  const pending = useRef(null);
  const change = value => { pending.current = value; setDraft(value); };
  // Reads the ref, not the state, so a second call in the same tick does nothing.
  const settle = () => {
    const raw = pending.current;
    pending.current = null;
    setDraft(null);
    if (raw === null) return;
    const count = Number(raw);
    if (String(raw).trim() !== '' && Number.isSafeInteger(count) && count >= 1 && count !== strip.pixelCount) onCommit(count);
  };
  return <input type="number" className="lyr-wire-px" data-testid={`wire-pixels-${strip.id}`} data-wire-pixels={strip.id}
                aria-label={`${strip.name} pixels`} readOnly={locked}
                title={locked ? 'Wiring is locked' : 'Pixels in this strip. Type a number, then Enter or Tab for the next strip.'}
                min={1} step={1} inputMode="numeric" value={draft ?? String(strip.pixelCount)}
                onFocus={event => event.target.select()}
                onChange={event => change(event.target.value)}
                onBlur={settle}
                onKeyDown={event => {
                  event.stopPropagation();
                  if (event.key === 'Enter') { event.preventDefault(); settle(); onStep(event.currentTarget, event.shiftKey ? -1 : 1); }
                  else if (event.key === 'Escape') { event.preventDefault(); pending.current = null; setDraft(null); event.currentTarget.blur(); }
                }}/>;
}

// Double-click a GPIO header: set the LEDs per meter of every strip on that pin
// at once. A strip that needs its own density gets it from its own options.
function PinOptions({ pin, strips, actionsRef, locked, onClose, onApplied }) {
  const dialogRef = useRef(null);
  const [error, setError] = useState('');
  const actions = actionsRef?.current || {};
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  const densities = strips.map(strip => actions.densityOf?.(strip.id));
  const mixed = new Set(densities).size > 1;
  const pixels = strips.reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
  const apply = value => {
    const live = actionsRef?.current || {};
    if (live.setDensityMany) { setError(live.setDensityMany(strips.map(strip => strip.id), value) || ''); onApplied(); return; }
    let firstError = '';
    const handled = new Set();
    // A divided strip shares one density, so it is applied once. Those go first:
    // they write the density table whole, which would undo a plain strip set before them.
    const ordered = [...strips].sort((a, b) => (live.densityScope?.(a.id) ? 0 : 1) - (live.densityScope?.(b.id) ? 0 : 1));
    for (const strip of ordered) {
      const scope = live.densityScope?.(strip.id) || '';
      if (scope) { if (handled.has(scope)) continue; handled.add(scope); }
      const message = live.setDensity?.(strip.id, value);
      if (message && !firstError) firstError = message;
    }
    setError(firstError);
    onApplied();
  };
  return (
    <dialog ref={dialogRef} className="lopt" data-testid="pin-options-dialog" aria-labelledby="pin-options-title"
            onClose={onClose} onCancel={() => { /* Escape closes it; the close event follows. */ }}
            onClick={event => { if (event.target === dialogRef.current) dialogRef.current.close(); }}>
      <div className="lopt-card">
        <h2 id="pin-options-title" className="lopt-title">GPIO {pin} options</h2>
        <div className="lopt-grid">
          <span className="lopt-label">On this GPIO</span>
          <span data-testid="pin-options-summary">{strips.length === 1 ? '1 strip' : `${strips.length} strips`}, {pixels} pixels</span>

          <label className="lopt-label" htmlFor="pin-density">LEDs per meter</label>
          <span className="lopt-density">
            <DensitySelect id="pin-density" testId="pin-density" label={`LEDs per meter for GPIO ${pin}`} actions={actions}
              value={densities[0]} mixed={mixed} disabled={locked} onChange={apply}/>
            <span className="lopt-help">Sets every strip on this GPIO. Double-click one strip to give it a different density.</span>
          </span>
        </div>
        {locked && <p className="lopt-locked" data-testid="pin-options-locked">Wiring is locked. Unlock it to change this.</p>}
        {error && <p className="lopt-error" role="alert">{error}</p>}
        <div className="lopt-foot">
          <button type="button" className="btn primary" data-testid="pin-options-done" onClick={() => dialogRef.current?.close()}>Done</button>
        </div>
      </div>
    </dialog>
  );
}

export function WiringPanel({ state, actionsRef, locked, onLock, onUnlock, onSplit, onCombine, onOpenOptions, liveSlot = null, livePhone = false }) {
  const {
    strips, layers, gpioColors, hidden, setHidden, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
    placeStripOnPath,
  } = state;
  const panelRef = useRef(null);
  const [renaming, setRenaming] = useState(null); // strip id
  const [pinOptions, setPinOptions] = useState(null); // pin number
  const [message, showMessage] = useTimedMessage();
  // The card actions read the project as it is now; after one runs, ask for a
  // fresh read now and again next frame, since the project state lands later.
  const [, setTick] = useState(0);
  const refresh = () => {
    setTick(count => count + 1);
    window.requestAnimationFrame(() => setTick(count => count + 1));
  };
  const actions = actionsRef?.current || {};

  // "On the lights": the picked strips show white with red end pixels on the
  // real strip too. Live frames only, never saved, never started by itself, and
  // the card's own look comes back when it stops (the placed look's stream).
  const { compiledWiring, projectId } = useProject();
  const card = useCardStatus({ enabled: true });
  const cardId = card.status?.cardId;
  const [liveWanted, setLiveWanted] = useState(false);
  const [liveProblem, setLiveProblem] = useState('');
  const streamOwner = useLiveStreamOwner();
  const markerRef = useRef({ strips, compiledWiring, selected: [] });
  markerRef.current = {
    strips, compiledWiring,
    selected: [...new Set([...(selectedStripIds || []), selStripId].filter(Boolean))],
  };
  const live = useLiveFrameStream({
    running: liveWanted && card.connected && Boolean(compiledWiring?.ok),
    host: card.host || '', cardId, projectId,
    getFrame: () => wiringMarkerPhysicalFrame(markerRef.current.strips, markerRef.current.compiledWiring, { selectedIds: markerRef.current.selected }),
  });
  useEffect(() => { if (streamOwner && streamOwner !== 'wiring') setLiveWanted(false); }, [streamOwner]);
  useEffect(() => { if (!liveWanted) releaseLiveStream('wiring'); }, [liveWanted]);
  useEffect(() => () => releaseLiveStream('wiring'), []);
  useEffect(() => { setLiveWanted(false); }, [projectId, cardId]);
  useEffect(() => {
    const problem = liveStreamProblem(live);
    if (!problem || !liveWanted) return;
    setLiveProblem(problem);
    setLiveWanted(false);
    showMessage(`The lights are not following: ${problem}.`);
  }, [live, liveWanted, showMessage]);
  const liveReason = !card.connected
    ? 'Connect the card to see this on the strips.'
    : !compiledWiring?.ok ? 'The wiring is not complete yet, so the lights cannot follow it.' : '';

  // The artwork wears the same alternating tones, so the list and the strips agree.
  const tints = wiringTints(gpioColors);
  const groups = (gpioColors?.groups || [])
    .map(group => ({ ...group, strips: (group.strips || []).filter(Boolean) }))
    .filter(group => group.strips.length);
  const pinOf = new Map();
  for (const group of groups) for (const strip of group.strips) pinOf.set(strip.id, group.output.pin);
  const unplaced = (strips || []).filter(strip => !pinOf.has(strip.id));
  const selectedIds = new Set([...(selectedStripIds || []), selStripId].filter(Boolean));
  // Strips a card rebuilt as straight placeholders, not yet on the artwork.
  const notOnArtwork = new Set(unplacedStripIds(strips));
  const showUnplacedNote = notOnArtwork.size > 0 && hasArtworkPaths(layers);
  const pinCount = groups.length;
  const stripCount = (strips || []).length;

  const canMoveTo = (stripId, pin) => (actions.gpioChoicesForStrip?.(stripId) || []).some(choice => choice.pin === pin && !choice.reason);
  const inUse = new Set(groups.map(group => group.output.pin));
  const anyStripId = groups[0]?.strips[0]?.id ?? unplaced[0]?.id;
  const freePins = !locked && anyStripId != null
    ? (actions.gpioChoicesForStrip?.(anyStripId) || []).filter(choice => !choice.reason && !inUse.has(choice.pin)).map(choice => choice.pin)
    : [];

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    disabled: locked || Boolean(renaming),
    resolve: (kind, ids, x, y) => {
      const element = document.elementFromPoint(x, y);
      // Over an artwork line on the canvas: the strip would be placed on it.
      // The nearest line counts, so a hairline does not have to be hit exactly.
      if (!element || !panelRef.current?.contains(element)) {
        const pathId = nearestArtworkLine(x, y);
        const entry = pathId ? pathEntryForId(layers, pathId) : null;
        return entry ? { kind: 'path', entry } : null;
      }
      if (!element || !panelRef.current?.contains(element)) return null;
      const chip = element.closest('[data-wire-free]');
      if (chip) return { kind: 'pin', pin: Number(chip.dataset.wireFree) };
      const head = element.closest('[data-wire-pin-head]');
      if (head) return { kind: 'pin', pin: Number(head.dataset.wirePinHead) };
      const rowElement = element.closest('[data-wire-row]');
      if (rowElement && rowElement.dataset.wirePin !== '') {
        const box = rowElement.getBoundingClientRect();
        const fraction = (y - box.top) / (box.height || 1);
        return { kind: 'row', targetId: rowElement.dataset.wireRow, pin: Number(rowElement.dataset.wirePin), mode: fraction < 0.5 ? 'before' : 'after' };
      }
      return null;
    },
    allows: (kind, ids, drop) => {
      const id = ids[0];
      if (drop.kind === 'path') return Boolean(placeStripOnPath) && drop.entry?.svgLength > 0;
      const from = pinOf.get(id);
      if (drop.kind === 'row') {
        if (drop.targetId === id) return false;
        return drop.pin === from || canMoveTo(id, drop.pin);
      }
      return drop.pin !== from && canMoveTo(id, drop.pin);
    },
    commit: (kind, ids, drop) => {
      const id = ids[0];
      if (drop.kind === 'path') {
        const result = placeStripOnPath?.(id, drop.entry);
        if (result && result.ok === false) showMessage(result.error);
        return;
      }
      if (drop.kind === 'row' && drop.pin === pinOf.get(id)) {
        actions.moveStripsInGpioOrder?.([id], drop.targetId, drop.mode);
        refresh();
        return;
      }
      showMessage(actions.assignStripGpio?.(id, drop.pin) || '');
      refresh();
    },
  });

  const stepFrom = (element, direction) => {
    const fields = [...(panelRef.current?.querySelectorAll('[data-wire-pixels]') || [])];
    fields[fields.indexOf(element) + direction]?.focus();
  };

  // A line before or after the strip being dropped near; the pin's own header
  // outlines when the strip would move to that pin.
  const rowMark = strip => {
    if (!drag?.allowed || drag.drop?.kind !== 'row' || drag.drop.targetId !== strip.id) return undefined;
    return drag.drop.pin === pinOf.get(drag.ids[0]) ? drag.drop.mode : undefined;
  };
  const headMark = pin => {
    if (!drag?.allowed || !drag.drop || drag.drop.kind === 'path' || drag.drop.pin !== pin || drag.drop.pin === pinOf.get(drag.ids[0])) return undefined;
    return 'into';
  };

  // The density of every strip on a pin, as the card actions report it now.
  const densityOf = id => actions.densityOf?.(id);
  const closePinOptions = () => {
    const pin = pinOptions;
    setPinOptions(null);
    window.requestAnimationFrame(() => panelRef.current?.querySelector(`[data-wire-pin-head="${pin}"]`)?.focus());
  };

  const stripRow = (strip, order, sameDensity = true) => {
    const pin = pinOf.get(strip.id);
    const selected = selectedIds.has(strip.id);
    const isHidden = Boolean(hidden?.[strip.id]);
    const flip = actions.flipInfo?.(strip.id) || { flipped: false, reason: '' };
    const reverseOff = locked || Boolean(flip.reason);
    const lifted = drag?.ids.includes(strip.id);
    const isRenaming = renaming === strip.id;
    const offArtwork = notOnArtwork.has(strip.id);
    const pick = event => {
      if (suppressClickRef.current) return;
      if (event.shiftKey || event.metaKey || event.ctrlKey) toggleStripSel(strip.id); else selectStrip(strip.id);
    };
    return (
      <div key={strip.id}
           className={`lyr-row lyr-wire-row${selected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${lifted ? ' is-lifted' : ''}${locked ? ' is-locked' : ''}${offArtwork ? ' is-unplaced' : ''}`}
           data-testid={`wire-strip-${strip.id}`} data-wire-row={strip.id} data-wire-pin={pin ?? ''} data-drop={rowMark(strip)}
           tabIndex={-1} style={{ '--depth': 1, '--drop-depth': 1 }}
           title={`${strip.name}. Double-click for options, or its name to rename.`}
           {...handlers('strip', [strip.id], strip.name)}
           onClick={pick}
           onDoubleClick={event => { if (!event.target.closest('button, input, select')) onOpenOptions?.(strip.id); }}
           onKeyDown={event => {
             if (event.target !== event.currentTarget) return;
             if (event.key === 'F2') { event.preventDefault(); setRenaming(strip.id); }
             // The keyboard route for the drag: one step along the wire, focus stays on the row.
             if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
               event.preventDefault();
               if (locked) { showMessage('Wiring is locked'); return; }
               showMessage(actions.moveStep?.(strip.id, event.key === 'ArrowUp' ? 'up' : 'down') || '');
               refresh();
               window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
                 panelRef.current?.querySelector(`[data-wire-row="${CSS.escape(strip.id)}"]`)?.focus();
               }));
             }
           }}>
        <button type="button" className="lyr-eye" data-no-drag tabIndex={-1} data-testid={`wire-eye-${strip.id}`}
                aria-label={`${isHidden ? 'Show' : 'Hide'} ${strip.name}`} title={isHidden ? 'Show this strip' : 'Hide this strip'}
                onClick={event => { event.stopPropagation(); setHidden(current => ({ ...current, [strip.id]: !current[strip.id] })); }}>
          {isHidden ? Icon.eyeOff : Icon.eye}
        </button>
        {pin == null
          ? <span className="lyr-tab is-mix" title="Not on an output yet" aria-hidden="true">-</span>
          : <span className="lyr-tab" style={{ background: tints.get(strip.id) || schematicStripColor(strip, gpioColors) }} title={`GPIO ${pin}`} aria-hidden="true">{pin}</span>}
        <span className="lyr-indent" aria-hidden="true"/>
        <span className="lyr-wire-n" title="Place along the wire" aria-hidden="true">{order}</span>
        {offArtwork && <span className="lyr-unplaced-dot" data-testid={`wire-unplaced-${strip.id}`} title="Not on the artwork yet" role="img" aria-label="Not on the artwork yet"/>}
        {!offArtwork && strip.traceCheck && <span className="lyr-unplaced-dot is-check" data-testid={`wire-check-${strip.id}`} title="Placed by size. Another strip has the same LED count, so check this one is on the right line. Drag it onto another line to move it." role="img" aria-label="Check this strip is on the right line"/>}
        {isRenaming
          ? <NameField value={strip.name} label={`New name for ${strip.name}`}
                       onCommit={name => renameStrip(strip.id, name)} onDone={() => setRenaming(null)}/>
          : <span className="lyr-name" onDoubleClick={event => { event.stopPropagation(); setRenaming(strip.id); }}>{strip.name}</span>}
        {!sameDensity && densityOf(strip.id) > 0 && (
          <span className="lyr-wire-dens" data-testid={`wire-density-${strip.id}`} title="LEDs per meter">{densityOf(strip.id)}/m</span>
        )}
        <button type="button" className="lyr-icon lyr-wire-rev" data-no-drag tabIndex={-1} data-testid={`wire-reverse-${strip.id}`}
                aria-label={`Reverse ${strip.name}`} aria-pressed={flip.flipped} disabled={reverseOff}
                title={flip.reason || (locked ? 'Wiring is locked' : flip.flipped ? 'Reversed: fed from the far end. Press to undo.' : 'Reverse the direction of this strip')}
                onClick={event => { event.stopPropagation(); actions.flip?.(strip.id); refresh(); }}>{Icon.flip}</button>
        <PixelField strip={strip} locked={locked} onStep={stepFrom}
                    onCommit={count => { showMessage(actions.setCount?.(strip.id, count) || ''); refresh(); }}/>
      </div>
    );
  };

  const pinGroup = group => {
    const pin = group.output.pin;
    const ids = group.strips.map(strip => strip.id);
    const allHidden = ids.every(id => hidden?.[id]);
    const pixels = group.strips.reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
    const densities = group.strips.map(strip => densityOf(strip.id));
    const sameDensity = new Set(densities).size === 1;
    return (
      <div key={`pin-${pin}`} className="lyr-wire-group" role="group" aria-label={`GPIO ${pin}`}>
        <div className="lyr-row lyr-wire-head" data-testid={`wire-pin-${pin}`} data-wire-pin-head={pin} data-drop={headMark(pin)}
             tabIndex={-1} title={`GPIO ${pin}. Double-click for options.`}
             onDoubleClick={event => { if (!event.target.closest('button, input, select')) setPinOptions(pin); }}>
          <button type="button" className="lyr-eye" data-no-drag tabIndex={-1} data-testid={`wire-pin-eye-${pin}`}
                  aria-label={`${allHidden ? 'Show' : 'Hide'} everything on GPIO ${pin}`} title={allHidden ? 'Show every strip on this pin' : 'Hide every strip on this pin'}
                  onClick={() => setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !allHidden; return next; })}>
            {allHidden ? Icon.eyeOff : Icon.eye}
          </button>
          <span className="lyr-tab" style={{ background: schematicStripColor(group.strips[0], gpioColors) }} title={`GPIO ${pin}`} aria-hidden="true">{pin}</span>
          <span className="lyr-wire-out" title={`Plugs into pin ${pin}`}>{Icon.output}<span className="lyr-name lyr-layer-name">GPIO {pin}</span></span>
          {sameDensity && densities[0] > 0 && (
            <span className="lyr-wire-dens" data-testid={`wire-pin-density-${pin}`} title="LEDs per meter">{densities[0]}/m</span>
          )}
          <span className="lyr-wire-total" title="Pixels on this pin" data-testid={`wire-pin-total-${pin}`}>{pixels}</span>
        </div>
        {group.strips.map((strip, index) => stripRow(strip, index + 1, sameDensity))}
      </div>
    );
  };

  return (
    <section ref={panelRef} className={`lyr lyr-wiring${drag ? ' is-dragging' : ''}`} data-testid="wiring-panel" aria-label="Wiring">
      <div className="pnl-bar pnl-bar-plain" data-testid="wiring-titlebar">
        <span className="pnl-title">Wiring</span>
        <span className="pnl-sub">{stripCount === 1 ? '1 strip' : `${stripCount} strips`} on {pinCount === 1 ? '1 pin' : `${pinCount} pins`}</span>
      </div>

      <div className="lyr-scroll">
        {actions.legacyGpioPending?.() && (
          <div className="lyr-row lyr-wire-notice" role="alert" data-testid="wire-legacy-confirm">
            <span className="lyr-name">Check that these pins match your card.</span>
            <button type="button" className="btn" data-testid="wire-legacy-confirm-ok"
                    onClick={() => { actions.confirmLegacyGpio?.(); refresh(); }}>Looks right</button>
          </div>
        )}
        {showUnplacedNote && (
          <div className="lyr-row lyr-wire-notice is-quiet" role="note" data-testid="wire-unplaced-note">
            <span className="lyr-name">
              {notOnArtwork.size === 1 ? '1 strip is' : `${notOnArtwork.size} strips are`} not on the artwork yet. Drag a line onto a strip, or a strip onto a line.
            </span>
            <button type="button" className="btn" data-testid="wire-trace" title="Put each strip on an artwork line by size: the most LEDs on the longest line. Wiring does not change."
                    onClick={() => {
                      const result = state.traceStripsOntoArtwork?.();
                      if (!result?.ok) showMessage('No line fits these strips by size. Drag each strip onto its line.');
                      else if (result.left) showMessage(`${result.placed} placed. ${result.left} did not fit a line by size: drag ${result.left === 1 ? 'it' : 'them'} on.`);
                    }}>Trace artwork</button>
          </div>
        )}
        {groups.map(pinGroup)}
        {unplaced.length > 0 && (
          <div className="lyr-wire-group" role="group" aria-label="Strips not on a pin">
            <div className="lyr-row lyr-wire-head" data-testid="wire-nopin">
              <span className="lyr-eye" aria-hidden="true"/>
              <span className="lyr-tab is-mix" aria-hidden="true">-</span>
              <span className="lyr-name lyr-layer-name">Not on a pin</span>
            </div>
            {unplaced.map((strip, index) => stripRow(strip, index + 1))}
          </div>
        )}
      </div>

      {message && <p className="lyr-foot-error" role="alert">{message}</p>}

      <div className="lyr-foot">
        {/* Only while a strip is dragged, and floating over the list, so no row moves. */}
        {drag && freePins.length > 0 && (
          <div className="lyr-wire-free" data-testid="wire-free">
            <span className="lyr-wire-free-label">Unused GPIOs</span>
            {freePins.map(pin => (
              <span key={pin} className="lyr-wire-chip" data-wire-free={pin} data-testid={`wire-free-pin-${pin}`}
                    data-drop={drag.allowed && drag.drop?.kind === 'pin' && drag.drop.pin === pin ? 'into' : undefined}
                    title={`Drop here to move the strip to GPIO ${pin}`}>{pin}</span>
            ))}
          </div>
        )}
        <LedTotal state={state} testId="wire-total-leds" onError={showMessage}/>
        {(() => {
          // Split acts on the one selected strip: it becomes two, each with half the pixels.
          const picked = [...selectedIds];
          const only = picked.length === 1 ? picked[0] : null;
          const reason = locked ? 'Unlock wiring to split a strip' : !only ? 'Select one strip to split it in two' : (actions.splitReason?.(only) || '');
          return (
            <button type="button" className="lyr-icon" data-testid="wire-split" disabled={Boolean(reason)}
                    aria-label="Split the selected strip in two"
                    title={reason || 'Split the selected strip in two. Then type the pixels for each half.'}
                    onClick={() => { const message = onSplit?.(only); if (message) showMessage(message); }}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="4.500" r="1.800"/><circle cx="4" cy="11.500" r="1.800"/><path d="M5.500 5.500 13.500 12M5.500 10.500 13.500 4"/></svg>
            </button>
          );
        })()}
        {selectedIds.size >= 2 && (() => {
          const picked = [...selectedIds];
          const info = actions.combineInfo?.(picked) || { can: false, reason: 'Combine is not ready yet' };
          const reason = locked ? 'Unlock wiring to combine strips' : info.can ? '' : info.reason;
          return (
            <button type="button" className="btn" data-testid="wire-combine" disabled={Boolean(reason)}
                    title={reason || 'Combine the selected strips into one strip'}
                    onClick={() => { const message = onCombine?.(picked); if (message) showMessage(message); refresh(); }}>
              Combine
            </button>
          );
        })()}
        <button type="button" className="lyr-mirror-btn lyr-lock-btn" data-testid="wire-lock" onClick={locked ? onUnlock : onLock}
                title={locked ? 'Let the pins, order, direction and pixel counts change again' : 'Freeze the pins, order, direction and pixel counts, then go to Arrange'}>
          {locked ? 'Unlock wiring' : 'Lock wiring'}
        </button>
      </div>
      <LiveSwitch slot={liveSlot} phone={livePhone} testId="wire-live" on={liveWanted}
                  sending={liveWanted && live?.state === 'live' && live?.delivered === true} problem={liveProblem}
                  disabled={Boolean(liveReason) || live?.state === 'stopping'}
                  title={liveReason || (liveWanted ? 'Live is on. Click to stop.' : 'Live: show white with red end pixels on the real strip while you set pixel counts')}
                  onToggle={() => { setLiveProblem(''); if (!liveWanted) claimLiveStream('wiring'); setLiveWanted(!liveWanted); }}/>

      {pinOptions != null && (() => {
        const group = groups.find(item => item.output.pin === pinOptions);
        return group
          ? <PinOptions pin={pinOptions} strips={group.strips} actionsRef={actionsRef} locked={locked} onClose={closePinOptions} onApplied={refresh}/>
          : null;
      })()}

      {drag && <div className={`lyr-ghost${drag.allowed ? '' : ' is-blocked'}`} style={{ left: drag.x, top: drag.y }} aria-hidden="true">{drag.label}</div>}
    </section>
  );
}
