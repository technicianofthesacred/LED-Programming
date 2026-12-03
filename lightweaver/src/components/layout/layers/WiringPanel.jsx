import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { pinGround, schematicStripColor } from '../shared/gpioColors.js';
import { usePointerDrag, useRowShift } from './usePointerDrag.js';
import { wiringTints } from './layerTints.js';
import { hasArtworkPaths, pathEntryForId, unplacedStripIds } from '../../../lib/cardPlaceholderStrip.js';
import { guideQueue, joinedPathEntry, nextInQueue, previousInQueue, needsPlacing } from '../../../lib/placementGuide.js';
import { nearestArtworkLine } from './nearestLine.js';
import { DensitySelect } from './LayerOptions.jsx';
import { RowDragGhost } from './RowDragGhost.jsx';
import { PinTestButton } from '../modes/PinTestButton.jsx';
import { useProject } from '../../../state/ProjectContext.jsx';
import { useCardStatus } from '../../../hooks/useCardStatus.js';
import { wiringMarkerPhysicalFrame } from '../../../lib/wiringMarker.js';
import { CardWiringDiffersLine, useCardWiringGuard } from './CardWiringGuard.jsx';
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
  lockShut: <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>,
  lockOpen: <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 4.9-.7"/></svg>,
  // An output: a plug with two pins. It stands in for the words, the number is in the tab beside it.
  output: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 1.500v3.500M10.5 1.500v3.500M3.500 5h9v2.500a4.500 4.500 0 0 1-9 0zM8 12v2.500"/></svg>,
  test: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 1.500 4 9h3.500L7 14.500 12 7H8.500z"/></svg>,
  walk: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.400"/><circle cx="8" cy="8" r="1.400"/><circle cx="13" cy="8" r="1.400"/><path d="M4.800 8h1.400M9.800 8h1.400"/></svg>,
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
// What a pin is called on screen, in one place.
const PIN_WORD = 'GPIO';
const pinName = pin => `${PIN_WORD} ${pin}`;

// How long Live stays on after a test or check that turned it on ends, so the next one shows at once.
const AUTO_LIVE_GRACE_MS = 8000;
// How long each strip stays lit while walking a pin's wire.
export const WALK_STEP_MS = 900;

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

// The LEDs on one pin, typed straight into its GPIO row. A new total is
// shared out among that pin's strips by length; other pins keep theirs.
function PinTotal({ pin, total, readOnly, title, onCommit }) {
  const [draft, setDraft] = useState(null);
  const escaped = useRef(false);
  const commit = raw => {
    setDraft(null);
    const count = Number(raw);
    if (String(raw).trim() === '' || !Number.isSafeInteger(count) || count < 1 || count === total) return;
    onCommit(count);
  };
  return (
    <input type="number" className="lyr-wire-px lyr-wire-total" data-no-drag data-testid={`wire-pin-total-${pin}`}
           aria-label={`LEDs on ${pinName(pin)}`} title={title} readOnly={readOnly}
           min={1} step={1} inputMode="numeric" value={draft ?? String(total)}
           onClick={event => event.stopPropagation()}
           onFocus={event => event.target.select()}
           onChange={event => setDraft(event.target.value)}
           onBlur={event => { if (escaped.current) { escaped.current = false; return; } if (draft !== null) commit(event.target.value); }}
           onKeyDown={event => {
             event.stopPropagation();
             if (event.key === 'Enter') { event.preventDefault(); if (draft !== null) commit(event.currentTarget.value); event.currentTarget.blur(); }
             if (event.key === 'Escape') { event.preventDefault(); escaped.current = true; setDraft(null); event.currentTarget.blur(); }
           }}/>
  );
}

// The pixel count of one strip, typed straight into the row.
function PixelField({ strip, locked, onCommit, onStep, onCounting = null }) {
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
                title={locked ? 'Wiring is locked' : 'LEDs in this strip. While you are in this box the strip shows on the lights with its last LED red: press Up or Down to move it one LED at a time, or type a number and press Enter.'}
                min={1} step={1} inputMode="numeric" value={draft ?? String(strip.pixelCount)}
                onFocus={event => { event.target.select(); onCounting?.(true); }}
                onChange={event => change(event.target.value)}
                onBlur={() => { settle(); onCounting?.(false); }}
                onKeyDown={event => {
                  event.stopPropagation();
                  if (event.key === 'Enter') { event.preventDefault(); settle(); onStep(event.currentTarget, event.shiftKey ? -1 : 1); }
                  // One LED more or fewer, at once, so the red end LED on the real strip follows each press.
                  else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !locked) {
                    event.preventDefault();
                    const base = pending.current !== null && Number.isSafeInteger(Number(pending.current)) ? Number(pending.current) : strip.pixelCount;
                    const next = Math.max(1, base + (event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? 10 : 1));
                    pending.current = null;
                    setDraft(null);
                    if (next !== strip.pixelCount) onCommit(next);
                  }
                  else if (event.key === 'Escape') { event.preventDefault(); pending.current = null; setDraft(null); event.currentTarget.blur(); }
                }}/>;
}

// Double-click a GPIO header: set the LEDs per meter of every strip on that pin
// at once. A strip that needs its own density gets it from its own options.
// The pop-up that asks which pin a new GPIO uses. Every pin the card offers is
// shown in number order: the free ones can be chosen, the ones already carrying
// strips are shown as taken, so the owner sees the whole card at once.
function NewPinDialog({ free, taken, onPick, onClose, title = `New ${PIN_WORD}`, ask = 'Which pin on the card does it plug into?', after = 'Dimmed pins are in use. Nothing changes until you move a strip onto the new pin.', current = null }) {
  const dialogRef = useRef(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  const pins = [...new Set([...free, ...taken])].sort((x, y) => x - y);
  return (
    <dialog ref={dialogRef} className="lopt lopt-newpin" data-testid="wire-new-gpio-dialog" aria-labelledby="new-pin-title"
            onCancel={event => { event.preventDefault(); onClose(); }}
            onClick={event => { if (event.target === dialogRef.current) onClose(); }}>
      <header className="lopt-head">
        <h2 id="new-pin-title" className="lopt-title">{title}</h2>
      </header>
      <div className="lopt-newpin-body">
        <p className="lopt-help">{free.length ? ask : 'Every pin this card offers already has strips on it.'}</p>
        <div className="lopt-pin-grid" role="group" aria-label="Pins on the card">
          {pins.map(pin => (free.includes(pin)
            ? <button key={pin} type="button" className="lopt-pin" data-testid={`wire-new-gpio-pin-${pin}`} title={`Add ${pinName(pin)}`} onClick={() => onPick(pin)}>{pin}</button>
            : <span key={pin} className={`lopt-pin is-taken${pin === current ? ' is-current' : ''}`} data-testid={`wire-new-gpio-taken-${pin}`} title={pin === current ? 'Where these strips are now' : `${pinName(pin)} already has strips`} aria-label={pin === current ? `${pinName(pin)}, now` : `${pinName(pin)}, in use`}>{pin}</span>
          ))}
        </div>
        <p className="lopt-help">{after}</p>
      </div>
      <footer className="lopt-foot">
        <button type="button" className="btn" data-testid="wire-new-gpio-cancel" onClick={onClose}>Cancel</button>
      </footer>
    </dialog>
  );
}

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

export function WiringPanel({ state, actionsRef, locked, onLock, onUnlock, onSplit, onCombine, onOpenOptions, onGuideStrip = null, liveSlot = null, livePhone = false }) {
  const {
    strips, layers, gpioColors, hidden, setHidden, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
    placeStripOnPath, pathSel, clearLayoutSelection,
  } = state;
  const panelRef = useRef(null);
  const [renaming, setRenaming] = useState(null); // strip id
  const [pinOptions, setPinOptions] = useState(null); // pin number
  // GPIOs the owner has added that hold no strip yet: they show as empty groups
  // to drop strips into. They exist only on this screen until a strip lands.
  const [newPins, setNewPins] = useState([]);
  const [pinPicker, setPinPicker] = useState(false);
  const [changingPin, setChangingPin] = useState(null); // a GPIO whose strips move to another pin
  const [message, showMessage] = useTimedMessage();
  // The card actions read the project as it is now; after one runs, ask for a
  // fresh read now and again next frame, since the project state lands later.
  const [, setTick] = useState(0);
  const refresh = () => {
    setTick(count => count + 1);
    window.requestAnimationFrame(() => setTick(count => count + 1));
  };
  const actions = actionsRef?.current || {};

  // "On the lights": the picked strips show white with a blue first and red last pixel on the
  // real strip too. Live frames only, never saved, never started by itself, and
  // the card's own look comes back when it stops (the placed look's stream).
  const { compiledWiring, projectId } = useProject();
  const card = useCardStatus({ enabled: true });
  const cardId = card.status?.cardId;
  // Frames here follow this project's wiring: hold them back while the card holds different pins or counts.
  const wiringGuard = useCardWiringGuard(card);
  const [liveWanted, setLiveWanted] = useState(false);
  const [liveProblem, setLiveProblem] = useState('');
  const streamOwner = useLiveStreamOwner();
  const markerRef = useRef({ strips, compiledWiring, selected: [] });
  // Guided placement: { queue, current } while it runs. Its strip is the marker.
  const [guide, setGuide] = useState(null);
  // A test of one pin on the lights: { pin, ids, step } while it runs. `step` is
  // null while the whole pin shows, or the place in `ids` while walking the wire.
  const [pinTest, setPinTest] = useState(null);
  // Check wiring: every strip white with a blue first and red last LED, on the
  // artwork and on the real lights, until it is turned off. It follows every
  // cut, split, flip and move as it happens (the frame is rebuilt from the
  // wiring each time), and the card's own patterns come back when it stops.
  const [checkAll, setCheckAll] = useState(false);
  const allStripIds = (strips || []).map(strip => strip.id);
  const testIds = pinTest ? (pinTest.step == null ? pinTest.ids : [pinTest.ids[pinTest.step]].filter(Boolean)) : null;
  markerRef.current = {
    strips, compiledWiring,
    selected: guide ? [guide.current] : testIds || (checkAll ? allStripIds : [...new Set([...(selectedStripIds || []), selStripId].filter(Boolean))]),
  };
  const live = useLiveFrameStream({
    running: liveWanted && card.connected && Boolean(compiledWiring?.ok) && !wiringGuard.blocked,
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
  const liveSending = liveWanted && live?.state === 'live' && live?.delivered === true;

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
  // The per-row "not on the artwork yet" mark only means something when there are lines to put a strip on.
  const markUnplaced = hasArtworkPaths(layers);
  // Strips the guide still covers: unplaced ones and ones a trace placed by guess.
  const toPlace = new Set(strips.filter(needsPlacing).map(strip => strip.id));
  const guessed = toPlace.size - notOnArtwork.size;
  const showUnplacedNote = toPlace.size > 0 && hasArtworkPaths(layers) && !guide;
  const pinCount = groups.length;
  const stripCount = (strips || []).length;

  // ── Place with the lights ────────────────────────────────────────────────
  // Lights one strip at a time; the owner clicks its line on the artwork. Only
  // the live marker frames above ever reach the card.
  // Live that the guide, a pin test or Check wiring turned on by itself. It
  // goes off again a few seconds after the last of them ends, not at once, so
  // the next test or check lights the strip straight away instead of waiting
  // for the card to hand its patterns back and take the stream again.
  const autoLiveRef = useRef(false);
  const autoOffTimer = useRef(null);
  const activeRef = useRef(false);
  activeRef.current = Boolean(guide) || Boolean(pinTest) || checkAll;
  const autoLiveOn = () => {
    window.clearTimeout(autoOffTimer.current);
    autoOffTimer.current = null;
    if (!liveWanted && !liveReason) { claimLiveStream('wiring'); setLiveProblem(''); setLiveWanted(true); autoLiveRef.current = true; }
  };
  const autoLiveOff = () => {
    if (!autoLiveRef.current) return;
    window.clearTimeout(autoOffTimer.current);
    autoOffTimer.current = window.setTimeout(() => {
      autoOffTimer.current = null;
      if (activeRef.current || !autoLiveRef.current) return;
      autoLiveRef.current = false;
      setLiveWanted(false);
    }, AUTO_LIVE_GRACE_MS);
  };
  useEffect(() => {
    if (liveWanted) return;
    autoLiveRef.current = false;
    window.clearTimeout(autoOffTimer.current);
    autoOffTimer.current = null;
  }, [liveWanted]);
  useEffect(() => () => window.clearTimeout(autoOffTimer.current), []);
  const guideStrip = guide ? (strips || []).find(strip => strip.id === guide.current) : null;
  const pathSelList = pathSel || [];
  const pathSelKey = pathSelList.map(entry => `${entry.layerId}/${entry.pathId ?? ''}`).join('|');
  const [shiftHeld, setShiftHeld] = useState(false);
  const shiftStartedRef = useRef(false); // the current line selection was begun with Shift
  const onGuideStripRef = useRef(onGuideStrip);
  onGuideStripRef.current = onGuideStrip;

  const finishGuide = leftCount => {
    setGuide(null);
    showMessage(leftCount === 0
      ? 'All strips are on the artwork.'
      : `${leftCount} ${leftCount === 1 ? 'strip is' : 'strips are'} still to place or check.`);
  };
  const startGuide = () => {
    const queue = guideQueue(strips, state.wiring);
    if (!queue.length) return;
    clearLayoutSelection?.();
    shiftStartedRef.current = false;
    autoLiveOn();
    setGuide({ queue, current: queue[0] });
  };
  // Moves on from the current strip, which is placed or skipped, or ends.
  const advanceGuide = (placedId = null) => {
    if (!guide) return;
    const next = nextInQueue(guide.queue, strips, guide.current);
    if (next) { setGuide({ ...guide, current: next }); return; }
    finishGuide([...toPlace].filter(id => id !== placedId).length);
  };
  const placeGuideOn = entry => {
    if (!guide || !entry || !placeStripOnPath) return;
    const id = guide.current;
    const result = placeStripOnPath(id, entry);
    clearLayoutSelection?.();
    shiftStartedRef.current = false;
    if (result && result.ok === false) { showMessage(result.error); return; }
    advanceGuide(id);
  };

  useEffect(() => {
    if (!guide) return undefined;
    const sync = event => setShiftHeld(Boolean(event.shiftKey));
    const release = () => setShiftHeld(false);
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', release);
      setShiftHeld(false);
    };
  }, [Boolean(guide)]); // eslint-disable-line react-hooks/exhaustive-deps
  // One plain click on one line places the strip. A selection begun with Shift,
  // or one that holds several lines, waits for "Place on these lines".
  useEffect(() => {
    if (!guide || !guideStrip) return;
    if (pathSelList.length === 0) { shiftStartedRef.current = false; return; }
    if (shiftHeld || pathSelList.length > 1) { shiftStartedRef.current = true; return; }
    if (shiftStartedRef.current) return;
    placeGuideOn(pathSelList[0]);
  }, [pathSelKey, shiftHeld, guide]); // eslint-disable-line react-hooks/exhaustive-deps
  // The strip is gone (Undo, a delete) or nothing is left to place: the guide ends.
  useEffect(() => {
    if (!guide) return;
    if (!guideStrip) { setGuide(null); return; }
    if (toPlace.size === 0) finishGuide(0);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setGuide(null); }, [projectId]);
  // Live comes back off if the guide turned it on.
  const guideOn = Boolean(guide);
  useEffect(() => {
    if (!guideOn) autoLiveOff();
  }, [guideOn]);
  // The canvas draws the marker for the same strips: the guide's, or the pin under test.
  const guideId = guide?.current ?? null;
  const markedKey = guideId != null ? String(guideId) : testIds ? testIds.join(',') : checkAll ? `all:${allStripIds.join(',')}` : '';
  useEffect(() => {
    onGuideStripRef.current?.(guideId != null ? guideId : testIds && testIds.length ? testIds : checkAll && allStripIds.length ? allStripIds : null);
  }, [markedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Testing a pin. It turns Live on when the card allows it and off again after,
  // unless Live was already on. Picking a row, the guide, a new project or a
  // changed wire order ends it.
  const lockKey = `lw_wiring_total_locks_v1:${projectId || 'none'}`;
  const [lockedPins, setLockedPins] = useState(() => new Set());
  useEffect(() => {
    try { setLockedPins(new Set(JSON.parse(localStorage.getItem(lockKey) || '[]').map(Number))); } catch { setLockedPins(new Set()); }
  }, [lockKey]);
  const toggleTotalLock = pin => setLockedPins(current => {
    const next = new Set(current);
    if (next.has(pin)) next.delete(pin); else next.add(pin);
    try { localStorage.setItem(lockKey, JSON.stringify([...next])); } catch { /* the lock still works for this visit */ }
    return next;
  });
  const toggleCheck = () => {
    if (checkAll) {
      setCheckAll(false);
      return;
    }
    if (wiringGuard.blocked) { wiringGuard.noteTry(); return; }
    autoLiveOn();
    setCheckAll(true);
  };
  useEffect(() => { setCheckAll(false); }, [projectId]);
  useEffect(() => { if (!checkAll) autoLiveOff(); }, [checkAll]); // eslint-disable-line react-hooks/exhaustive-deps
  const startPinTest = (pin, ids, walk) => {
    if (!ids.length) return;
    if (wiringGuard.blocked) { wiringGuard.noteTry(); return; }
    autoLiveOn();
    setPinTest({ pin, ids, step: walk ? 0 : null });
  };
  // Minus or plus on the picked strip: one LED fewer or more, with that strip alone on the lights.
  const neighbourOf = strip => {
    const group = groups.find(item => item.output.pin === pinOf.get(strip.id));
    const index = group ? group.strips.findIndex(item => item.id === strip.id) : -1;
    return index >= 0 ? group.strips[index + 1] || null : null;
  };
  // How far this strip can move by `delta` LEDs: 0 when it cannot.
  const canStep = (strip, delta) => {
    const count = Number(strip.pixelCount) || 0;
    if (count + delta < 1) return false;
    if (!lockedPins.has(pinOf.get(strip.id))) return true;
    const neighbour = neighbourOf(strip);
    return Boolean(neighbour) && (Number(neighbour.pixelCount) || 0) - delta >= 1;
  };
  const stepCount = (strip, delta) => {
    if (!canStep(strip, delta)) return;
    if (!(pinTest?.counting && pinTest.ids[0] === strip.id)) countOnLights(strip.id, pinOf.get(strip.id), true);
    const count = Number(strip.pixelCount) || 0;
    const problem = actions.setCount?.(strip.id, count + delta) || '';
    showMessage(problem);
    refresh();
    if (problem || !lockedPins.has(pinOf.get(strip.id))) return;
    // The count actions read the strips as they were at the click, so the next
    // strip's change waits one frame for this one to land, then uses fresh actions.
    const neighbour = neighbourOf(strip);
    const neighbourCount = (Number(neighbour.pixelCount) || 0) - delta;
    window.requestAnimationFrame(() => {
      showMessage(actionsRef?.current?.setCount?.(neighbour.id, neighbourCount) || '');
      refresh();
    });
  };
  const countOnLights = (stripId, pin, on) => {
    if (on) {
      if (wiringGuard.blocked) { wiringGuard.noteTry(); return; }
      autoLiveOn();
      setPinTest({ pin, ids: [stripId], step: null, counting: true });
    } else setPinTest(current => (current?.counting && current.ids[0] === stripId ? null : current));
  };
  // LEDs the connected card drives on each pin right now (from its last status), or null with no card.
  const cardPins = card.connected && Array.isArray(card.status?.outputs)
    ? new Map(card.status.outputs.map(output => [Number(output.pin ?? output.gpio), Number(output.pixels ?? output.count) || 0]))
    : null;
  const testOn = Boolean(pinTest);
  useEffect(() => {
    if (!testOn) autoLiveOff();
  }, [testOn]);
  const walking = pinTest && pinTest.step != null;
  useEffect(() => {
    if (!walking) return undefined;
    const timer = window.setTimeout(() => {
      setPinTest(current => {
        if (!current || current.step == null) return current;
        // After the last strip the whole pin shows again.
        return current.step + 1 < current.ids.length ? { ...current, step: current.step + 1 } : { ...current, step: null };
      });
    }, WALK_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [walking, pinTest?.step]); // eslint-disable-line react-hooks/exhaustive-deps
  const selectionKey = [...new Set([...(selectedStripIds || []), selStripId].filter(Boolean))].join(',');
  const selectionAtTest = useRef('');
  useEffect(() => { if (testOn) selectionAtTest.current = selectionKey; }, [testOn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (testOn && selectionKey !== selectionAtTest.current) setPinTest(current => (current?.counting ? current : null)); }, [selectionKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (guideOn) setPinTest(null); }, [guideOn]);
  useEffect(() => { setPinTest(null); }, [projectId]);
  useEffect(() => () => { onGuideStripRef.current?.(null); }, []);
  useEffect(() => {
    if (!guideId) return;
    panelRef.current?.querySelector(`[data-wire-row="${CSS.escape(guideId)}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [guideId]);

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
  const dropSlot = useRowShift(drag, () => panelRef.current);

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
  // An added GPIO stops being "new" once a strip is on it, and the list forgets
  // them all when the project changes.
  const emptyPins = newPins.filter(pin => !inUse.has(pin));
  useEffect(() => { if (emptyPins.length !== newPins.length) setNewPins(emptyPins); }); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setNewPins([]); setPinPicker(false); }, [projectId]);
  const pickablePins = freePins.filter(pin => !emptyPins.includes(pin));
  const addPin = pin => { setNewPins(current => (current.includes(pin) ? current : [...current, pin])); setPinPicker(false); };
  // The whole GPIO moves: every strip on it goes to the new pin in wire order,
  // and a locked total stays locked on the new pin.
  const moveWholePin = (fromPin, toPin) => {
    setChangingPin(null);
    const group = groups.find(item => item.output.pin === fromPin);
    if (!group || fromPin === toPin) return;
    // One strip per frame: each move reads the wiring the one before it left,
    // so the strips arrive in wire order instead of overwriting one another.
    const queue = group.strips.filter(strip => canMoveTo(strip.id, toPin)).map(strip => strip.id);
    let problem = queue.length < group.strips.length ? `Some strips cannot go on ${pinName(toPin)}.` : '';
    const landed = id => Number(actionsRef?.current?.outputForStrip?.(id)?.pin) === Number(toPin);
    const next = () => {
      const id = queue.shift();
      if (id == null) { showMessage(problem); refresh(); return; }
      const message = actionsRef?.current?.assignStripGpio?.(id, toPin) || '';
      problem = message || problem;
      refresh();
      // Wait for this strip to land (the panel's actions refresh after a render), up to a second.
      let frames = 0;
      const wait = () => {
        if (message || landed(id) || frames++ > 60) { next(); return; }
        window.requestAnimationFrame(wait);
      };
      window.requestAnimationFrame(wait);
    };
    next();
    if (lockedPins.has(fromPin)) setLockedPins(current => {
      const next = new Set(current); next.delete(fromPin); next.add(toPin);
      try { localStorage.setItem(lockKey, JSON.stringify([...next])); } catch { /* still locked for this visit */ }
      return next;
    });
  };
  // Moves every selected strip that can go there onto the pin, in list order.
  const moveSelectedTo = pin => {
    let problem = '';
    for (const strip of strips) {
      if (!selectedIds.has(strip.id) || pinOf.get(strip.id) === pin || !canMoveTo(strip.id, pin)) continue;
      problem = actions.assignStripGpio?.(strip.id, pin) || problem;
    }
    if (problem) showMessage(problem);
    refresh();
  };
  const emptyGroup = pin => {
    const movable = [...selectedIds].filter(id => pinOf.get(id) !== pin && canMoveTo(id, pin));
    return (
      <div key={`new-pin-${pin}`} className="lyr-wire-group" role="group" aria-label={pinName(pin)}>
        <div className="lyr-row lyr-wire-head is-empty-pin" data-testid={`wire-pin-${pin}`} data-wire-pin-head={pin} data-drop={headMark(pin)}
             title={`${pinName(pin)} has no strips yet. Drop a strip here.`}>
          <span className="lyr-eye" aria-hidden="true"/>
          <span className="lyr-tab is-mix" aria-hidden="true">{pin}</span>
          <span className="lyr-wire-out">{Icon.output}<span className="lyr-name lyr-layer-name">{pinName(pin)}</span></span>
          <span className="lyr-wire-empty" data-testid={`wire-pin-empty-${pin}`}>{movable.length ? '' : 'Drop strips here'}</span>
          {movable.length > 0 && (
            <button type="button" className="btn" data-no-drag data-testid={`wire-pin-move-selected-${pin}`}
                    title="Move the selected strips onto this pin" onClick={() => moveSelectedTo(pin)}>
              Move {movable.length} selected here
            </button>
          )}
          <button type="button" className="lyr-icon" data-no-drag data-testid={`wire-pin-remove-${pin}`}
                  aria-label={`Remove empty ${pinName(pin)}`} title="Remove this empty pin from the list"
                  onClick={() => setNewPins(current => current.filter(item => item !== pin))}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>
          </button>
        </div>
      </div>
    );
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

  // `firstLed` is where this strip starts on its pin's wire (1 for the first LED), or null off a pin.
  const stripRow = (strip, order, sameDensity = true, firstLed = null) => {
    const pin = pinOf.get(strip.id);
    const selected = selectedIds.has(strip.id);
    const isHidden = Boolean(hidden?.[strip.id]);
    const lifted = drag?.ids.includes(strip.id);
    const isRenaming = renaming === strip.id;
    const offArtwork = notOnArtwork.has(strip.id);
    const pick = event => {
      if (suppressClickRef.current) return;
      // Picking a strip takes the lights over from a pin test (the count box keeps its own).
      setPinTest(current => (current?.counting ? current : null));
      if (event.shiftKey || event.metaKey || event.ctrlKey) toggleStripSel(strip.id); else selectStrip(strip.id);
    };
    return (
      <div key={strip.id}
           className={`lyr-row lyr-wire-row${selected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${lifted ? ' is-lifted' : ''}${locked ? ' is-locked' : ''}${offArtwork ? ' is-unplaced' : ''}${guide?.current === strip.id ? ' is-guide' : ''}${testIds?.includes(strip.id) ? ' is-testing' : ''}`}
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
                aria-label={`${isHidden ? 'Show' : 'Hide'} ${strip.name}`} title={isHidden ? 'Show this strip on the artwork again' : 'Hide this strip on the artwork. The lights are not changed.'}
                onClick={event => { event.stopPropagation(); setHidden(current => ({ ...current, [strip.id]: !current[strip.id] })); }}>
          {isHidden ? Icon.eyeOff : Icon.eye}
        </button>
        {pin == null
          ? <span className="lyr-tab is-mix" title="Not on an output yet" aria-hidden="true">-</span>
          : <span className="lyr-tab is-swatch" style={{ background: tints.get(strip.id) || schematicStripColor(strip, gpioColors) }} title={pinName(pin)} aria-hidden="true"/>}
        <span className="lyr-indent" aria-hidden="true"/>
        {offArtwork && markUnplaced && <span className="lyr-unplaced-dot" data-testid={`wire-unplaced-${strip.id}`} title="Not on the artwork yet" role="img" aria-label="Not on the artwork yet"/>}
        {!offArtwork && strip.traceCheck && <span className="lyr-unplaced-dot is-check" data-testid={`wire-check-${strip.id}`} title="Placed by size. Another strip has the same LED count, so check this one is on the right line. Drag it onto another line to move it." role="img" aria-label="Check this strip is on the right line"/>}
        {isRenaming
          ? <NameField value={strip.name} label={`New name for ${strip.name}`}
                       onCommit={name => renameStrip(strip.id, name)} onDone={() => setRenaming(null)}/>
          : <span className="lyr-name" onDoubleClick={event => { event.stopPropagation(); setRenaming(strip.id); }}>{strip.name}</span>}
        {!sameDensity && densityOf(strip.id) > 0 && (
          <span className="lyr-wire-dens" data-testid={`wire-density-${strip.id}`} title="LEDs per meter">{densityOf(strip.id)}/m</span>
        )}
        {/* Minus, count, plus on every strip, always in the same place. With the
            pin's total locked, an LED more here is one fewer on the next strip. */}
        <span className="lyr-wire-stepper" data-no-drag>
          {/* Flip: the pattern plays the other way along this strip. One click,
              beside the count, with the same rules as Strip options' Reverse direction. */}
          {(() => {
            const flip = actions.flipInfo?.(strip.id) || { flipped: false, reason: 'Not on an output yet' };
            const reason = locked ? 'Wiring is locked' : flip.reason;
            return (
              <button type="button" className={`lyr-wire-step lyr-wire-flip${flip.flipped ? ' is-on' : ''}`} tabIndex={-1}
                      data-testid={`wire-flip-${strip.id}`} aria-pressed={flip.flipped}
                      aria-label={`Flip ${strip.name}`} disabled={Boolean(reason)}
                      title={reason || (flip.flipped ? 'Flipped: the pattern starts from the other end. Click to put it back.' : 'Flip: play the pattern from the other end of this strip')}
                      onClick={event => { event.stopPropagation(); actions.flip?.(strip.id); refresh(); }}>
                {Icon.flip}
              </button>
            );
          })()}
          <button type="button" className="lyr-wire-step" tabIndex={-1} data-testid={`wire-step-down-${strip.id}`}
                  aria-label={`One LED fewer on ${strip.name}`} disabled={locked || pin == null || !canStep(strip, -1)}
                  onClick={event => { event.stopPropagation(); stepCount(strip, -1); }}>−</button>
          <PixelField strip={strip} locked={locked || (pin != null && lockedPins.has(pin))} onStep={stepFrom}
                      onCounting={on => countOnLights(strip.id, pinOf.get(strip.id), on)}
                      onCommit={count => { showMessage(actions.setCount?.(strip.id, count) || ''); refresh(); }}/>
          <button type="button" className="lyr-wire-step" tabIndex={-1} data-testid={`wire-step-up-${strip.id}`}
                  aria-label={`One LED more on ${strip.name}`} disabled={locked || pin == null || !canStep(strip, 1)}
                  onClick={event => { event.stopPropagation(); stepCount(strip, 1); }}>+</button>
        </span>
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
             tabIndex={-1} title={`GPIO ${pin}. Double-click for options.`} style={{ '--pin-ground': pinGround(pin) }}
             onDoubleClick={event => { if (!event.target.closest('button, input, select')) setPinOptions(pin); }}>
          <button type="button" className="lyr-eye" data-no-drag tabIndex={-1} data-testid={`wire-pin-eye-${pin}`}
                  aria-label={`${allHidden ? 'Show' : 'Hide'} everything on GPIO ${pin}`} title={allHidden ? 'Show these strips on the artwork again' : 'Hide these strips on the artwork so you can see what is under them. The lights are not changed.'}
                  onClick={() => setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !allHidden; return next; })}>
            {allHidden ? Icon.eyeOff : Icon.eye}
          </button>
          <button type="button" className="lyr-wire-out lyr-wire-pinbtn" data-no-drag data-testid={`wire-pin-change-${pin}`} disabled={locked}
                  aria-haspopup="dialog" title={locked ? 'Wiring is locked' : `Plugs into pin ${pin}. Click to move these strips to another pin.`}
                  onClick={event => { event.stopPropagation(); setChangingPin(pin); }}>
            {Icon.output}<span className="lyr-name lyr-layer-name">GPIO {pin}</span>
          </button>
          {sameDensity && densities[0] > 0 && (
            <span className="lyr-wire-dens" data-testid={`wire-pin-density-${pin}`} title="LEDs per meter">{densities[0]}/m</span>
          )}
          {(() => {
            const testing = pinTest?.pin === pin && !pinTest.counting;
            const stepping = testing && pinTest.step != null;
            const onCard = cardPins ? cardPins.get(pin) || 0 : null;
            // A pin the card does not drive yet stays dark whatever is sent to it.
            const dark = onCard === 0;
            const lights = dark ? ' The card does not drive this pin yet: press Save to card first.' : liveReason ? ` ${liveReason}` : '';
            return (
              <>
                <button type="button" className="lyr-icon lyr-wire-test" data-no-drag tabIndex={-1} data-testid={`wire-pin-test-${pin}`}
                        aria-pressed={testing && !stepping} aria-label={`Test ${pinName(pin)} on the lights`} disabled={dark}
                        title={testing && !stepping ? 'Stop the test' : `Light only this pin's strips, white with a blue first LED and a red last LED.${lights}`}
                        onClick={event => { event.stopPropagation(); if (testing && !stepping) setPinTest(null); else startPinTest(pin, ids, false); }}>
                  {Icon.test}
                </button>
                {ids.length > 1 && (
                  <button type="button" className="lyr-icon lyr-wire-test" data-no-drag tabIndex={-1} data-testid={`wire-pin-walk-${pin}`}
                          aria-pressed={stepping} aria-label={`Walk the wire on ${pinName(pin)}`} disabled={dark}
                          title={stepping ? 'Stop walking' : `Light this pin's strips one after another, in wire order.${lights}`}
                          onClick={event => { event.stopPropagation(); if (stepping) setPinTest(null); else startPinTest(pin, ids, true); }}>
                    {Icon.walk}
                  </button>
                )}
              </>
            );
          })()}
          {cardPins && cardPins.get(pin) !== pixels && (
            <span className="lyr-wire-cardnote" data-testid={`wire-pin-card-${pin}`}
                  title={(cardPins.get(pin) || 0) === 0
                    ? 'The card does not drive this pin yet, so it stays dark. Press Save to card, then test it.'
                    : `The card is set for ${cardPins.get(pin)} LEDs on this pin and Studio has ${pixels}. LEDs past ${cardPins.get(pin)} stay dark until you press Save to card.`}>
              {(cardPins.get(pin) || 0) === 0 ? 'not on card' : `card: ${cardPins.get(pin)}`}
            </span>
          )}
          <PinTotal pin={pin} total={pixels} readOnly={locked || lockedPins.has(pin)}
                    title={locked ? 'Wiring is locked' : lockedPins.has(pin) ? 'Total locked: unlock it to type a new total' : 'LEDs on this pin. Type a new total and press Enter: it is shared out among these strips by length.'}
                    onCommit={count => {
                      const result = state.setPinLedCount?.(ids, count);
                      if (result && result.ok === false) showMessage(result.error || 'That total could not be set.');
                      refresh();
                    }}/>
          <button type="button" className="lyr-icon lyr-wire-lock" data-no-drag tabIndex={-1} data-testid={`wire-pin-lock-${pin}`}
                  aria-pressed={lockedPins.has(pin)} disabled={locked}
                  aria-label={lockedPins.has(pin) ? `Unlock the total on ${pinName(pin)}` : `Lock the total on ${pinName(pin)}`}
                  title={lockedPins.has(pin) ? 'Total locked: plus and minus move LEDs between neighbouring strips' : 'Lock this total'}
                  onClick={event => { event.stopPropagation(); toggleTotalLock(pin); }}>
            {lockedPins.has(pin) ? Icon.lockShut : Icon.lockOpen}
          </button>
        </div>
        {group.output?.id && !locked && <PinTestButton outputId={group.output.id} chosenPin={pin} cardHost={card.host || ''}/>}
        {(() => {
          // Each strip starts where the one before it on the wire ends.
          let next = 1;
          return group.strips.map((strip, index) => {
            const first = next;
            next += Number(strip.pixelCount) || 0;
            return stripRow(strip, index + 1, sameDensity, first);
          });
        })()}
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
        {guide && guideStrip && (() => {
          const position = guide.queue.indexOf(guide.current) + 1;
          const pin = pinOf.get(guide.current);
          const lights = guideStrip.pixelCount === 1 ? '1 LED' : `${guideStrip.pixelCount} LEDs`;
          return (
            <div className="lyr-row lyr-wire-notice is-quiet is-guide-bar" role="status" data-testid="wire-guide">
              <span className="lyr-name">
                Strip {position} of {guide.queue.length}: {pin != null ? `${pinName(pin)}, ` : ''}{lights}.{' '}
                {guideStrip.traceCheck === true
                  ? (liveSending ? 'It is lit white, blue at its first LED and red at its last, and drawn where the trace guessed. Click its real line, or say it is right.' : 'It is drawn where the trace guessed. Click its real line, or say it is right.')
                  : (liveSending ? 'It is lit white, blue at its first LED and red at its last. Click its line on the artwork.' : 'Click its line on the artwork.')}
                {!card.connected && <span className="lyr-guide-quiet"> Card not connected, so nothing lights up.</span>}
              </span>
              <span className="lyr-wire-guide-btns">
                {pathSelList.length > 1 && (
                  <button type="button" className="btn primary" data-testid="wire-guide-place-many"
                          onClick={() => placeGuideOn(joinedPathEntry(pathSelList))}>Place on these {pathSelList.length} lines</button>
                )}
                {guideStrip.traceCheck === true && pathSelList.length === 0 && (
                  <button type="button" className="btn" data-testid="wire-guide-right" title="This strip is already on the right line"
                          onClick={() => { const id = guide.current; state.confirmStripPlaced?.(id); advanceGuide(id); }}>It is right</button>
                )}
                <button type="button" className="btn" data-testid="wire-guide-back" disabled={!previousInQueue(guide.queue, guide.current)}
                        onClick={() => { clearLayoutSelection?.(); setGuide({ ...guide, current: previousInQueue(guide.queue, guide.current) }); }}>Back</button>
                <button type="button" className="btn" data-testid="wire-guide-skip"
                        onClick={() => { clearLayoutSelection?.(); advanceGuide(null); }}>Skip</button>
                <button type="button" className="btn" data-testid="wire-guide-done"
                        onClick={() => finishGuide(toPlace.size)}>Done</button>
              </span>
            </div>
          );
        })()}
        {showUnplacedNote && (
          <div className="lyr-row lyr-wire-notice is-quiet" role="note" data-testid="wire-unplaced-note">
            <span className="lyr-name">
              {notOnArtwork.size > 0
                ? `${notOnArtwork.size === 1 ? '1 strip is' : `${notOnArtwork.size} strips are`} not on the artwork yet. Drag a line onto a strip, or a strip onto a line.`
                : `${guessed === 1 ? '1 strip was' : `${guessed} strips were`} placed by size, which is a guess. Check ${guessed === 1 ? 'it' : 'them'} with the lights.`}
            </span>
            {Boolean(placeStripOnPath) && (
              <button type="button" className="btn primary" data-testid="wire-guide-start"
                      title="Light one strip at a time on the real piece and click its line on the artwork"
                      onClick={startGuide}>Place with the lights</button>
            )}
            <button type="button" className="btn" data-testid="wire-trace" title="Put each strip on an artwork line by size: the most LEDs on the longest line. Wiring does not change."
                    onClick={() => {
                      const result = state.traceStripsOntoArtwork?.();
                      if (!result?.ok) showMessage('No line fits these strips by size. Drag each strip onto its line.');
                      else if (result.left) showMessage(`${result.placed} placed. ${result.left} did not fit a line by size: drag ${result.left === 1 ? 'it' : 'them'} on.`);
                    }}>Trace artwork</button>
          </div>
        )}
        {groups.map(pinGroup)}
        {emptyPins.map(emptyGroup)}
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
      {wiringGuard.showLine(liveWanted) && <CardWiringDiffersLine guard={wiringGuard}/>}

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
        <button type="button" className="lyr-wire-add" data-testid="wire-new-gpio" aria-haspopup="dialog" disabled={locked}
                title={locked ? 'Unlock wiring to add a pin' : 'Add another pin, then drop strips onto it'}
                onClick={() => setPinPicker(open => !open)}>
          <span aria-hidden="true">+</span> New {PIN_WORD}
        </button>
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
        <button type="button" className="lyr-mirror-btn lyr-lock-btn" data-testid="wire-check" aria-pressed={checkAll}
                onClick={toggleCheck}
                title={checkAll
                  ? 'Stop the check. The card goes back to its patterns.'
                  : `Every strip white, first LED blue, last LED red, on the artwork${liveReason ? '' : ' and the lights'}. Patterns pause until you stop it.${liveReason ? ` ${liveReason}` : ''}`}>
          {checkAll ? 'Stop check' : 'Check wiring'}
        </button>
        <button type="button" className="lyr-mirror-btn lyr-lock-btn" data-testid="wire-lock" onClick={locked ? onUnlock : onLock}
                title={locked ? 'Let the pins, order, direction and pixel counts change again' : 'Freeze the pins, order, direction and pixel counts, then go to Arrange'}>
          {locked ? 'Unlock wiring' : 'Lock wiring'}
        </button>
      </div>
      <LiveSwitch slot={liveSlot} phone={livePhone} testId="wire-live" on={liveWanted}
                  sending={liveSending} problem={liveProblem}
                  disabled={Boolean(liveReason) || live?.state === 'stopping'}
                  title={liveReason || (liveWanted ? 'Live is on. Click to stop.' : 'Live: show white with a blue first and red last pixel on the real strip while you set pixel counts')}
                  onToggle={() => { setLiveProblem(''); if (!liveWanted) claimLiveStream('wiring'); setLiveWanted(!liveWanted); }}/>

      {pinOptions != null && (() => {
        const group = groups.find(item => item.output.pin === pinOptions);
        return group
          ? <PinOptions pin={pinOptions} strips={group.strips} actionsRef={actionsRef} locked={locked} onClose={closePinOptions} onApplied={refresh}/>
          : null;
      })()}

      {pinPicker && (
        <NewPinDialog free={pickablePins} taken={[...inUse, ...emptyPins]} onPick={addPin} onClose={() => setPinPicker(false)}/>
      )}
      {changingPin != null && (
        <NewPinDialog free={[...freePins, ...emptyPins]} taken={[...inUse]} current={changingPin}
                      title={`Move ${pinName(changingPin)}`}
                      ask="Which pin are these strips really plugged into? They move together, in the same order."
                      after="Dimmed pins already have strips. To move one strip, drag its row onto another pin."
                      onPick={toPin => moveWholePin(changingPin, toPin)} onClose={() => setChangingPin(null)}/>
      )}
      {drag && <RowDragGhost drag={drag} slot={dropSlot}/>}
    </section>
  );
}
