import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { pinGround, schematicStripColor } from '../shared/gpioColors.js';
import { usePointerDrag, useRowShift } from './usePointerDrag.js';
import { wiringTints } from './layerTints.js';
import { hasArtworkPaths, pathEntryForId, unplacedStripIds } from '../../../lib/cardPlaceholderStrip.js';
import { guideQueue, joinedPathEntry, nextInQueue, previousInQueue, needsPlacing } from '../../../lib/placementGuide.js';
import { nearestArtworkLine } from './nearestLine.js';
import { RowDragGhost } from './RowDragGhost.jsx';
import { PinAdvanced } from './PinAdvanced.jsx';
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
  bulb: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.500 10.500a4 4 0 1 1 5 0v1.500h-5zM6.500 14h3"/></svg>,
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
export const PIN_WORD = 'GPIO';
export const pinName = pin => `${PIN_WORD} ${pin}`;

// Why a stream that was wanted is not reaching the strip, or '' while it is
// fine. A stream that died after starting ends 'restored' with its error kept.
// 'reconnecting' is not a problem: the director is trying again by itself, so
// the control stays on and says so (see lightsStateOf).
export function liveStreamProblem(live) {
  const failed = live?.state === 'error' || live?.state === 'superseded' || (live?.state === 'restored' && live?.error);
  if (!failed) return '';
  return String(live.error?.message || 'The card did not take the live frames').replace(/\.$/, '');
}

export const RECONNECTING_LINE = 'Reconnecting to the card. The lights will follow again by themselves.';

// The one short line that says what a lights control is doing, or null when it
// has nothing to say. `reason` is why it cannot play (shown while the owner has
// asked for it); otherwise it follows the control's status from the director.
export function lightsStateOf({ wanted, live, reason = '' }) {
  if (reason) return { tone: 'refused', text: reason };
  if (!wanted || !live) return null;
  if (live.state === 'reconnecting') return { tone: 'reconnecting', text: RECONNECTING_LINE };
  if (live.state === 'live' && live.delivered === true) return { tone: 'live', text: 'On the lights' };
  if (live.state === 'starting' || live.state === 'live') return { tone: 'starting', text: 'Starting' };
  return null;
}

export function LightsStateLine({ testId, state }) {
  if (!state) return null;
  return <p className={`lyr-lights-state is-${state.tone}`} role="status" data-testid={testId} data-lights-state={state.tone}>{state.text}</p>;
}

// A refusal the owner just earned by clicking a control that cannot play: kept
// for a few seconds, and dropped as soon as the reason goes away.
export function useLightsRefusal(reason, ms = 6000) {
  const [refusal, setRefusal] = useState(null);
  useEffect(() => {
    if (!refusal) return undefined;
    const timer = setTimeout(() => setRefusal(null), ms);
    return () => clearTimeout(timer);
  }, [refusal, ms]);
  useEffect(() => { if (!reason) setRefusal(null); }, [reason]);
  return [refusal, setRefusal];
}

export function LiveSwitch({ slot, phone = false, testId, on, sending = false, problem = '', disabled, blocked = false, title, onToggle }) {
  if (!slot) return null;
  return createPortal(
    <button type="button" className={`tb-btn la-live-btn${on ? ' active' : ''}${problem ? ' is-problem' : ''}${blocked ? ' is-blocked' : ''}`} data-testid={testId}
            data-live-state={problem ? 'problem' : sending ? 'sending' : on ? 'starting' : 'off'}
            aria-pressed={on} aria-label={phone ? 'Live' : undefined} title={title}
            aria-disabled={blocked || undefined}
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

// The small popover that asks which pin. Every pin the card offers is shown in
// number order: the free ones can be chosen, the ones already carrying strips
// are dimmed, and the current one is marked, so the owner sees the whole card at
// once. It opens in place under whatever asked for it. Escape or a click outside closes it.
function PinPopover({ free, taken, onPick, onClose, title = `New ${PIN_WORD}`, ask = 'Which pin on the card does it plug into?', after = 'Dimmed pins are in use.', current = null, above = false }) {
  const ref = useRef(null);
  useEffect(() => {
    const onDown = event => { if (!ref.current?.contains(event.target) && !event.target.closest?.('[data-wire-pin-opener]')) onClose(); };
    const onKey = event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); };
  }, [onClose]);
  const pins = [...new Set([...free, ...taken])].sort((x, y) => x - y);
  return (
    <div ref={ref} className={`lyr-wire-pop${above ? ' is-above' : ''}`} role="dialog" aria-label={title} data-testid="wire-new-gpio-dialog">
      <p className="lyr-wire-pop-title">{title}</p>
      <p className="lyr-wire-pop-help">{free.length ? ask : 'Every pin this card offers already has strips on it.'}</p>
      <div className="lyr-wire-pop-grid" role="group" aria-label="Pins on the card">
        {pins.map(pin => (free.includes(pin)
          ? <button key={pin} type="button" className="lyr-wire-pop-pin" data-testid={`wire-new-gpio-pin-${pin}`} title={`Use ${pinName(pin)}`} onClick={() => onPick(pin)}>{pin}</button>
          : <span key={pin} className={`lyr-wire-pop-pin is-taken${pin === current ? ' is-current' : ''}`} data-testid={`wire-new-gpio-taken-${pin}`} title={pin === current ? 'Where these strips are now' : `${pinName(pin)} already has strips`} aria-label={pin === current ? `${pinName(pin)}, now` : `${pinName(pin)}, in use`}>{pin}</span>
        ))}
      </div>
      <p className="lyr-wire-pop-help">{after}</p>
    </div>
  );
}

export function WiringPanel({ state, actionsRef, locked, reveal = null, selectedPin = null, onSelectPin = null, onSplit, onCombine, onOpenOptions, onGuideStrip = null, liveSlot = null, livePhone = false, continueLive = false, onOwnerLiveOff = null }) {
  const {
    strips, layers, gpioColors, hidden, setHidden, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
    placeStripOnPath, pathSel, clearLayoutSelection, selectStrips,
  } = state;
  const panelRef = useRef(null);
  const [renaming, setRenaming] = useState(null); // strip id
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
  // Counting on the lights: { pin, ids, counting: true } while a strip's LED box has focus.
  const [pinTest, setPinTest] = useState(null);
  // Test lights: the strips in scope white with a blue first and red last LED, on
  // the artwork and on the real lights, until it is turned off. The scope follows
  // the selection (a GPIO, a strip, or the whole piece). It follows every cut,
  // split, flip and move as it happens, and the card's own patterns come back when it stops.
  const [testLights, setTestLights] = useState(false);
  const allStripIds = (strips || []).map(strip => strip.id);
  const live = useLiveFrameStream({
    running: liveWanted && card.connected && Boolean(compiledWiring?.ok) && !wiringGuard.blocked,
    host: card.host || '', cardId, projectId,
    // A test the owner just asked for holds the lights over whatever else is on them.
    level: guide || pinTest || testLights ? 'test' : 'screen',
    getFrame: () => wiringMarkerPhysicalFrame(markerRef.current.strips, markerRef.current.compiledWiring, { selectedIds: markerRef.current.selected }),
  });
  // Another control taking the lights stands the Live switch down, but never a
  // test in progress: a test holds the lights at its own level.
  useEffect(() => { if (streamOwner && streamOwner !== 'wiring' && !activeRef.current) setLiveWanted(false); }, [streamOwner]);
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
  const [refusal, setRefusal] = useLightsRefusal(liveReason);
  // Arrange had the lights on when the owner came here: the marker takes them
  // over at once, with no gap, and Live stays on while this tab is in front.
  // Declared after the reset above so it wins on the first render.
  const continuedRef = useRef(false);
  useEffect(() => {
    if (!continueLive || continuedRef.current || liveReason) return;
    continuedRef.current = true;
    claimLiveStream('wiring');
    setLiveWanted(true);
  }, [continueLive, liveReason]);

  // The artwork wears the same alternating tones, so the list and the strips agree.
  const tints = wiringTints(gpioColors);
  const groups = (gpioColors?.groups || [])
    .map(group => ({ ...group, strips: (group.strips || []).filter(Boolean) }))
    .filter(group => group.strips.length);
  const pinOf = new Map();
  for (const group of groups) for (const strip of group.strips) pinOf.set(strip.id, group.output.pin);
  const unplaced = (strips || []).filter(strip => !pinOf.has(strip.id));
  const selectedIds = new Set([...(selectedStripIds || []), selStripId].filter(Boolean));
  const pinSelected = selectedPin != null ? groups.find(group => group.output.pin === selectedPin) || null : null;
  // What Test lights shows: the selected GPIO, else the selected strips, else the whole piece.
  const scopeIds = pinSelected ? pinSelected.strips.map(strip => strip.id) : selectedIds.size ? [...selectedIds] : allStripIds;
  const wholePiece = !pinSelected && selectedIds.size === 0;
  const scopeLabel = pinSelected ? pinName(pinSelected.output.pin)
    : selectedIds.size === 1 ? (strips.find(strip => strip.id === [...selectedIds][0])?.name || 'strip')
    : selectedIds.size > 1 ? `${selectedIds.size} strips` : 'whole piece';
  // The strips lit right now (the guide's, the one being counted, or Test lights' scope), or null.
  const litIds = pinTest ? pinTest.ids : testLights ? scopeIds : null;
  const markedIds = litIds && !wholePiece ? litIds : pinTest ? pinTest.ids : null;
  markerRef.current = {
    strips, compiledWiring,
    selected: guide ? [guide.current] : litIds || [...selectedIds],
  };
  // Strips a card rebuilt as straight placeholders, not yet on the artwork.
  const notOnArtwork = new Set(unplacedStripIds(strips));
  // The per-row "not on the artwork yet" mark only means something when there are lines to put a strip on.
  const markUnplaced = hasArtworkPaths(layers);
  // Strips the guide still covers: unplaced ones and ones a trace placed by guess.
  const toPlace = new Set(strips.filter(needsPlacing).map(strip => strip.id));
  const guessed = toPlace.size - notOnArtwork.size;
  const showUnplacedNote = toPlace.size > 0 && hasArtworkPaths(layers) && !guide;
  const pinCount = groups.length;
  const totalLeds = (strips || []).reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);

  // ── Place with the lights ────────────────────────────────────────────────
  // Lights one strip at a time; the owner clicks its line on the artwork. Only
  // the live marker frames above ever reach the card.
  // Live that the guide, a pin test or Check wiring turned on by itself. It
  // goes off again as soon as the last of them ends. The next one needs no
  // wait to be quick: the director keeps the session through its own short
  // release grace, so a test started right after another lights at once.
  const autoLiveRef = useRef(false);
  const activeRef = useRef(false);
  activeRef.current = Boolean(guide) || Boolean(pinTest) || testLights;
  const autoLiveOn = () => {
    if (liveReason) return;
    // Always take the owner mark, so the other switches show off whatever was on before.
    claimLiveStream('wiring');
    if (!liveWanted) { setLiveProblem(''); setLiveWanted(true); autoLiveRef.current = true; }
  };
  const autoLiveOff = () => {
    if (!autoLiveRef.current || activeRef.current) return;
    autoLiveRef.current = false;
    setLiveWanted(false);
  };
  useEffect(() => {
    if (liveWanted) return;
    autoLiveRef.current = false;
  }, [liveWanted]);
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
  const markedKey = guideId != null ? String(guideId) : litIds ? `${wholePiece && !pinTest ? 'all:' : ''}${litIds.join(',')}` : '';
  useEffect(() => {
    onGuideStripRef.current?.(guideId != null ? guideId : litIds && litIds.length ? litIds : null);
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
  const toggleTest = () => {
    if (testLights) { setTestLights(false); return; }
    if (wiringGuard.blocked) { wiringGuard.noteTry(); return; }
    // The test still marks the artwork, but the owner is told the lights are not part of it.
    if (liveReason) setRefusal({ text: liveReason, from: 'check' });
    autoLiveOn();
    setTestLights(true);
  };
  useEffect(() => { setTestLights(false); }, [projectId]);
  useEffect(() => { if (!testLights) autoLiveOff(); }, [testLights]); // eslint-disable-line react-hooks/exhaustive-deps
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

  // A GPIO chip in Arrange sent the owner here: bring that strip's row into view.
  useEffect(() => {
    if (!reveal?.id) return;
    window.requestAnimationFrame(() => panelRef.current?.querySelector(`[data-wire-row="${CSS.escape(reveal.id)}"]`)?.scrollIntoView?.({ block: 'nearest' }));
  }, [reveal?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  // Picking a strip (here or on the artwork) takes the selection off a GPIO; a GPIO that is gone is not selected.
  useEffect(() => {
    if (selectedPin == null) return;
    if (selectedIds.size > 0 || !groups.some(group => group.output.pin === selectedPin)) onSelectPin?.(null);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { onSelectPin?.(null); }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps
  // With Test lights on, Up and Down walk the selection along the wire, so the light walks with it.
  const onPanelKey = event => {
    if (!testLights || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (event.target.closest?.('input, select, textarea, [role="dialog"]')) return;
    const order = groups.flatMap(group => group.strips.map(strip => strip.id));
    if (!order.length) return;
    event.preventDefault();
    const at = selectedIds.size === 1 ? order.indexOf([...selectedIds][0]) : -1;
    const next = event.key === 'ArrowDown' ? (at < 0 ? 0 : Math.min(order.length - 1, at + 1)) : (at < 0 ? order.length - 1 : Math.max(0, at - 1));
    onSelectPin?.(null);
    selectStrip(order[next]);
    window.requestAnimationFrame(() => panelRef.current?.querySelector(`[data-wire-row="${CSS.escape(order[next])}"]`)?.focus());
  };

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

  // `firstLed` is where this strip starts on its pin's wire (1 for the first LED), or null off a pin.
  const stripRow = (strip, order, sameDensity = true, firstLed = null) => {
    const pin = pinOf.get(strip.id);
    const selected = selectedIds.has(strip.id);
    const isHidden = Boolean(hidden?.[strip.id]);
    const lifted = drag?.ids.includes(strip.id);
    const isRenaming = renaming === strip.id;
    const offArtwork = notOnArtwork.has(strip.id);
    const showSteppers = selected || (pinTest?.counting && pinTest.ids[0] === strip.id);
    const pick = event => {
      if (suppressClickRef.current) return;
      // Picking a strip takes the lights over from a pin test (the count box keeps its own).
      setPinTest(current => (current?.counting ? current : null));
      onSelectPin?.(null);
      if (event.shiftKey || event.metaKey || event.ctrlKey) toggleStripSel(strip.id); else selectStrip(strip.id);
    };
    return (
      <div key={strip.id}
           className={`lyr-row lyr-wire-row${selected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${lifted ? ' is-lifted' : ''}${locked ? ' is-locked' : ''}${offArtwork ? ' is-unplaced' : ''}${guide?.current === strip.id ? ' is-guide' : ''}${markedIds?.includes(strip.id) ? ' is-testing' : ''}`}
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
        {firstLed != null && (
          <span className="lyr-wire-range" data-testid={`wire-range-${strip.id}`} title="Where this strip sits on the pin's wire">
            {(Number(strip.pixelCount) || 0) > 1 ? `${firstLed}-${firstLed + (Number(strip.pixelCount) || 0) - 1}` : firstLed}
          </span>
        )}
        {/* Flip and the count on every row. Minus and plus only on the picked row,
            or the one whose count is being typed. With the pin's total locked, an
            LED more here is one fewer on the next strip. */}
        <span className="lyr-wire-stepper" data-no-drag>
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
          {showSteppers && (
            <button type="button" className="lyr-wire-step" tabIndex={-1} data-testid={`wire-step-down-${strip.id}`}
                    aria-label={`One LED fewer on ${strip.name}`} disabled={locked || pin == null || !canStep(strip, -1)}
                    onClick={event => { event.stopPropagation(); stepCount(strip, -1); }}>−</button>
          )}
          <PixelField strip={strip} locked={locked || (pin != null && lockedPins.has(pin))} onStep={stepFrom}
                      onCounting={on => countOnLights(strip.id, pinOf.get(strip.id), on)}
                      onCommit={count => { showMessage(actions.setCount?.(strip.id, count) || ''); refresh(); }}/>
          {showSteppers && (
            <button type="button" className="lyr-wire-step" tabIndex={-1} data-testid={`wire-step-up-${strip.id}`}
                    aria-label={`One LED more on ${strip.name}`} disabled={locked || pin == null || !canStep(strip, 1)}
                    onClick={event => { event.stopPropagation(); stepCount(strip, 1); }}>+</button>
          )}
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
        <div className={`lyr-row lyr-wire-head${selectedPin === pin ? ' is-selected' : ''}`} role="row" aria-selected={selectedPin === pin}
             data-testid={`wire-pin-${pin}`} data-wire-pin-head={pin} data-drop={headMark(pin)}
             tabIndex={-1} title={`GPIO ${pin}. Click to see its settings in Advanced.`} style={{ '--pin-ground': pinGround(pin) }}
             onClick={() => { if (suppressClickRef.current) return; clearLayoutSelection?.(); selectStrips?.([]); onSelectPin?.(pin); }}>
          <button type="button" className="lyr-eye" data-no-drag tabIndex={-1} data-testid={`wire-pin-eye-${pin}`}
                  aria-label={`${allHidden ? 'Show' : 'Hide'} everything on GPIO ${pin}`} title={allHidden ? 'Show these strips on the artwork again' : 'Hide these strips on the artwork so you can see what is under them. The lights are not changed.'}
                  onClick={event => { event.stopPropagation(); setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = !allHidden; return next; }); }}>
            {allHidden ? Icon.eyeOff : Icon.eye}
          </button>
          <button type="button" className="lyr-tab lyr-wire-pinchip" data-no-drag data-wire-pin-opener data-testid={`wire-pin-change-${pin}`} disabled={locked}
                  style={{ background: schematicStripColor(group.strips[0], gpioColors) }}
                  aria-haspopup="dialog" aria-expanded={changingPin === pin} aria-label={`${pinName(pin)}. Change the pin`}
                  title={locked ? 'Wiring is locked' : `Plugs into pin ${pin}. Click to move these strips to another pin.`}
                  onClick={event => { event.stopPropagation(); setChangingPin(current => (current === pin ? null : pin)); }}>{pin}</button>
          <span className="lyr-name lyr-layer-name lyr-wire-pinname">{pinName(pin)}</span>
          {cardPins && cardPins.get(pin) !== pixels && (
            <span className="lyr-wire-cardnote" data-testid={`wire-pin-card-${pin}`}
                  title={(cardPins.get(pin) || 0) === 0
                    ? 'The card does not drive this pin yet, so it stays dark. Press Save to card, then test it.'
                    : `The card is set for ${cardPins.get(pin)} LEDs on this pin and Studio has ${pixels}. LEDs past ${cardPins.get(pin)} stay dark until you press Save to card.`}>
              {(cardPins.get(pin) || 0) === 0 ? 'not on card' : `card: ${cardPins.get(pin)}`}
            </span>
          )}
          <PinTotal pin={pin} total={pixels} readOnly={locked || lockedPins.has(pin)}
                    title={locked ? 'Wiring is locked' : lockedPins.has(pin) ? 'Total locked: unlock it in Advanced to type a new total' : 'LEDs on this pin. Type a new total and press Enter: it is shared out among these strips by length.'}
                    onCommit={count => {
                      const result = state.setPinLedCount?.(ids, count);
                      if (result && result.ok === false) showMessage(result.error || 'That total could not be set.');
                      refresh();
                    }}/>
        </div>
        {changingPin === pin && (
          <PinPopover free={[...freePins, ...emptyPins]} taken={[...inUse]} current={pin}
                      title={`Move ${pinName(pin)}`}
                      ask="Which pin are these strips really plugged into? They move together, in the same order."
                      after="Dimmed pins already have strips."
                      onPick={toPin => moveWholePin(pin, toPin)} onClose={() => setChangingPin(null)}/>
        )}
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
    <section ref={panelRef} className={`lyr lyr-wiring${drag ? ' is-dragging' : ''}`} data-testid="wiring-panel" aria-label="Wiring" onKeyDown={onPanelKey}>
      <div className="lyr-wire-testbar" data-testid="wire-testbar">
        {(() => {
          const onCard = cardPins && selectedPin != null ? cardPins.get(selectedPin) || 0 : null;
          const dark = onCard === 0;
          const reason = dark ? `The card does not drive ${pinName(selectedPin)} yet: press Save to card first.` : liveReason;
          return (
            <button type="button" className={`lyr-wire-testbtn${testLights ? ' is-on' : ''}`} data-testid="wire-check" aria-pressed={testLights}
                    disabled={dark && !testLights}
                    title={testLights
                      ? 'Stop the test. The card goes back to its patterns.'
                      : `Light ${wholePiece ? 'every strip' : scopeLabel} white, first LED blue, last LED red, on the artwork${reason ? '' : ' and the lights'}. Patterns pause until you stop it.${reason ? ` ${reason}` : ''}`}
                    onClick={toggleTest}>
              {Icon.bulb}<span>Test lights</span>
            </button>
          );
        })()}
        <span className="lyr-wire-scope" data-testid="wire-test-scope" title="What Test lights shows. Select a GPIO or a strip to narrow it.">{scopeLabel}</span>
        <span className="lyr-wire-legend" title="Blue is the first LED of a strip, red is the last.">
          <i className="is-first" aria-hidden="true"/>blue first<i className="is-last" aria-hidden="true"/>red last
        </span>
      </div>

      {(() => {
        const testActive = Boolean(guide) || Boolean(pinTest) || testLights;
        const fromCheck = testActive || refusal?.from === 'check';
        const lightsState = fromCheck
          ? lightsStateOf({ wanted: liveWanted, live, reason: liveReason || (refusal?.from === 'check' ? refusal.text : '') })
          : lightsStateOf({ wanted: liveWanted, live, reason: refusal?.from === 'live' ? refusal.text : '' });
        return <LightsStateLine testId={fromCheck ? 'wire-check-lights-state' : 'wire-live-lights-state'} state={lightsState}/>;
      })()}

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
        <button type="button" className="lyr-wire-add" data-testid="wire-new-gpio" data-wire-pin-opener aria-haspopup="dialog" aria-expanded={pinPicker} disabled={locked}
                title={locked ? 'Unlock wiring to add a pin' : 'Add another pin, then drop strips onto it'}
                onClick={() => setPinPicker(open => !open)}>
          <span aria-hidden="true">+</span> {PIN_WORD}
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
        {pinPicker && (
          <PinPopover above free={pickablePins} taken={[...inUse, ...emptyPins]} onPick={addPin} onClose={() => setPinPicker(false)}/>
        )}
        <span className="lyr-foot-count lyr-wire-totals" data-testid="wire-totals" title="Every LED on every pin">
          <span data-testid="wire-totals-leds">{totalLeds}</span>
          <span className="lyr-foot-unit">{totalLeds === 1 ? 'LED' : 'LEDs'} · {pinCount === 1 ? '1 pin' : `${pinCount} pins`}</span>
        </span>
      </div>
      <LiveSwitch slot={liveSlot} phone={livePhone} testId="wire-live" on={liveWanted}
                  sending={liveSending} problem={liveProblem}
                  disabled={live?.state === 'stopping'} blocked={Boolean(liveReason) && !liveWanted}
                  title={liveReason || (liveWanted ? 'Live is on. Click to stop.' : 'Live: show white with a blue first and red last pixel on the real strip while you set pixel counts')}
                  onToggle={() => {
                    if (liveReason && !liveWanted) { setRefusal({ text: liveReason, from: 'live' }); return; }
                    setLiveProblem('');
                    if (liveWanted) onOwnerLiveOff?.();
                    else claimLiveStream('wiring');
                    setLiveWanted(!liveWanted);
                  }}/>

      {selectedPin != null && pinSelected && (
        <PinAdvanced pin={selectedPin} strips={pinSelected.strips} actionsRef={actionsRef} locked={locked}
                     totalLocked={lockedPins.has(selectedPin)} onToggleTotalLock={() => toggleTotalLock(selectedPin)} onApplied={refresh}/>
      )}
      {drag && <RowDragGhost drag={drag} slot={dropSlot}/>}
    </section>
  );
}
