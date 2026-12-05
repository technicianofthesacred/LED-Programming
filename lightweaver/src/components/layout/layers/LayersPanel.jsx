import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import './layers-panel.css';
import { useProject } from '../../../state/ProjectContext.jsx';
import {
  activeGrouping, addBlankGrouping, addEmptyGrouping, addGrouping, addKaleidoscope, duplicateSwatch, insertStripAfter, removeSwatch, addLayer, canMoveNodes, findLayer, flattenGrouping, isKaleidoscope, KALEIDOSCOPE_SIDES,
  kaleidoscopeReflects, kaleidoscopeSidesOf, layerRef, removeKaleidoscope, setKaleidoscope,
  compileGroupingMap, duplicateLayer, moveNodes, playsOwnLook, releaseNodes, removeGrouping, removeLayer, renameGrouping, renameLayer, seedGrouping,
  resolveGrouping, selectGrouping, setLayerLook, setLayerLookOn, setStripLook, stripIdsIn, stripLookOf, stripRef, swatchOf, unsortedStripIds,
} from '../../../lib/groupings.js';
import { arrangementUseCounts, renamePlaylistComps, repointPlaylistArrangement } from '../../../lib/playlistArrangements.js';
import { playlistContainsComp, withCompInController } from '../../../lib/cardPlaylist.js';
import { arrangementCardFit } from '../../../lib/cardArrangement.js';
import { mirrorNeedsFlip } from '../../../lib/mirrorDirection.js';
import { REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import { svgLayerStripId } from '../../../lib/svgLayerWiring.js';
import { isPlacedSwatchOn, placedFitStrips, placedLookFromSwatch, presetSwatches } from '../../../lib/placedSwatches.js';
import { setPlacedLookPreview, setPlacedLookSavedAs, usePlacedLookPreview, usePlacedLookSavedAs } from '../canvas/mirrorEcho.js';
import { addOverlay, overlayDefaultName, removeOverlay, setOverlayHidden, updateOverlay } from '../../../lib/overlays.js';
import { normalizePlacedLook } from '../../../lib/placedLook.js';
import { overlayPresetPatch, presetAsPatch, savedOverlayPresets } from '../../../lib/overlayPresets.js';
import { normalizeOverlayEffects } from '../../../lib/overlayEffects.js';
import { overlayDropChange, overlayLiftItem, overlayRowsUnder } from './overlayPanel.js';
import { legacyInspectorDefault } from '../../../lib/layoutSideTab.js';
import { OverlayRow, OverlaysSection } from './OverlaysSection.jsx';
import { OverlaySettings, overlayTargetChoices } from './OverlaySettings.jsx';
import { overlayHistoryStep, selectOverlay, selectedOverlayIn, useSelectedOverlay } from './overlayStore.js';
import { getLookDesigner, setLookDesigner } from '../canvas/lookDesignerStore.js';
import { schematicStripColor } from '../shared/gpioColors.js';
import { useGroupings } from '../hooks/useGroupings.js';
import { arrangeTints, layerTint } from './layerTints.js';
import { usePointerDrag, useRowShift, startTouchHold } from './usePointerDrag.js';
import { PatternPanel, patternGradient, useRecentPatterns } from './PatternPanel.jsx';
import { LayerOptions } from './LayerOptions.jsx';
import { StripAdvanced } from './StripAdvanced.jsx';
import { RowDragGhost } from './RowDragGhost.jsx';
import { SelectionSection } from './SelectionSection.jsx';
import { SwatchOptions } from './SwatchOptions.jsx';
import { OverlayOptions } from './OverlayOptions.jsx';
import { SymmetryOptions } from './SymmetryOptions.jsx';
import { DockBarTools, DockPanel, PanelDock } from './dock/PanelDock.jsx';
import { useCompsCollapsed } from './dock/useCompsCollapsed.js';
import { LiveSwitch, LightsStateLine, lightsStateOf, liveStreamProblem, NameField, WiringPanel, pinName, useLightsRefusal, useTimedMessage } from './WiringPanel.jsx';
import { useCardStatus } from '../../../hooks/useCardStatus.js';
import { hasArtworkPaths, isCardPlaceholderStrip } from '../../../lib/cardPlaceholderStrip.js';
import { layoutPhysicalFrame } from '../../../lib/layoutLiveFrame.js';
import { CardWiringDiffersLine, useCardWiringGuard } from './CardWiringGuard.jsx';
import { claimLiveStream, releaseLiveStream, useLiveFrameStream, useLiveStreamOwner } from '../hooks/useLiveFrameStream.js';

// The Layers panel, laid out like Illustrator's.
//
// - Layers hold strips and other layers, to any depth. A layer opens and closes
//   with its arrow, hides with its eye, renames in place, and drags anywhere.
// - The order listed is the order it plays: a layer plays as one line through
//   everything inside it, top to bottom.
// - Kaleidoscope: a layer that cuts each group inside it into equal parts, the others reflecting the first. (Older mirror links still show and can be removed, but no new ones are made.)
// - Mirror is a link: a layer can show what another layer shows. Choose the
//   source in the options dialog.
// - Strips are the physical truth (pin colour, pixel count, flip, split). Those
//   are the same in every grouping. Rows show only the pin tab, the name and the
//   pixel count; every other action lives in the options dialog (double-click).
// - The switch at the top picks which grouping is shown and played.

const Icon = {
  chevron: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>,
  flip: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.5h10m-2.5-2.5 2.5 2.5-2.5 2.5M13.5 10.5h-10m2.5-2.5-2.5 2.5 2.5 2.5"/></svg>,
  mirror: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M5.500 5 2.500 8l3 3zM10.500 5l3 3-3 3z"/></svg>,
  kaleidoscope: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.500 13.500 4.750v6.500L8 14.500 2.500 11.250v-6.500zM8 1.500v13M2.500 4.750l11 6.500M13.500 4.750l-11 6.500"/></svg>,
  symmetry: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.500"/><path d="M8 2.500v11M2.500 8h11M4.100 4.100l7.800 7.800M11.900 4.100l-7.800 7.800"/></svg>,
  plus: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>,
  comp: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 4h7M2.500 8h5M2.500 12h4M11 7.500v5l3.500-2.500z"/></svg>,
  more: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.500" cy="8" r="0.800"/><circle cx="8" cy="8" r="0.800"/><circle cx="12.500" cy="8" r="0.800"/></svg>,
  eye: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/></svg>,
  eyeOff: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8S4 3.500 8 3.500c.9 0 1.700.2 2.400.5M14.500 8s-2.500 4.500-6.500 4.500c-.9 0-1.700-.2-2.400-.5M2.500 2.500l11 11"/></svg>,
  trash: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 4.500h11M6 4.500V3h4v1.500M4 4.500l.6 8.500h6.800l.6-8.500M6.500 7v4M9.500 7v4"/></svg>,
  duplicate: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.500 5.500h7v8h-7zM3.500 10.500v-8h7"/></svg>,
  sublayer: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.500v7h3.500M6.500 9.500 5 8m1.500 1.500L5 11M9 7.500h4.500v5H9z"/></svg>,
};

const closedKey = (projectId, groupingId) => `lw_layout_layers_closed:${String(projectId || 'default')}:${groupingId}`;
function readClosed(key) {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || '[]');
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch { return new Set(); }
}
function writeClosed(key, set) {
  try { window.localStorage.setItem(key, JSON.stringify([...set])); } catch { /* Kept in memory for this visit. */ }
}

const LAYERS_COLLAPSED_KEY = 'lw_layout_layers_panel_collapsed';
function readLayersCollapsed() {
  try { return window.localStorage.getItem(LAYERS_COLLAPSED_KEY) === '1'; } catch { return false; }
}
function writeLayersCollapsed(value) {
  try { window.localStorage.setItem(LAYERS_COLLAPSED_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}

// Arrangement tabs: each keeps at least this width, and the overflow button has a fixed width (see layers-panel.css).
const TAB_MIN_PX = 44;
const OVERFLOW_PX = 30;
// The `▸N` count on a tab. A tab that carries one needs this much more than TAB_MIN_PX.
const USES_PX = 22;

// Wiring and Arrange are two modes of the same panel. LayoutScreen owns the
// switch, the mode and the lock (it lives in the side column's top row) and
// hands them down.
export const LayersLockIcon = <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.500" y="7" width="9" height="6.500" rx="1"/><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2"/></svg>;

const WIRING_TAB_ICON = <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.500 1.500v3.500M10.500 1.500v3.500M3.500 5h9v2.500a4.500 4.500 0 0 1-9 0zM8 12v2.500"/></svg>;
const WIRING_LOCK_SHUT = <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.500" y="7" width="9" height="6.500" rx="1.200"/><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2"/></svg>;
const WIRING_LOCK_OPEN = <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.500" y="7" width="9" height="6.500" rx="1.200"/><path d="M5.500 7V5a2.500 2.500 0 0 1 4.900-.7"/></svg>;

const SWATCH_DRAG_PX = 6;
const PARTS_AT_ONCE = 12;
const LANDED_MS = 520;

const isLayerRef = ref => ref.startsWith('layer:');
const idOfRef = ref => ref.slice(ref.indexOf(':') + 1);
const nodeRef = node => (node.stripId ? stripRef(node.stripId) : layerRef(node.id));

// The lowest whole number no arrangement is named yet: 1, 2, 3...
export function nextCompNumber(groupings) {
  const taken = new Set((groupings || []).map(item => String(item.name).trim()));
  let n = 1;
  while (taken.has(String(n))) n += 1;
  return String(n);
}

export function LayersPanel({ state, actionsRef, liveFrameRef = null, mode, wiringLocked, onLockWiring, onUnlockWiring, onMode = null, symmetryRequest = 0, onPatternDrop, onPatternLanded, liveSlot = null, livePhone = false, onGuideStrip = null, onCutPreview = null }) {
  const { projectId, selectStrips, sectionTargets, standaloneController, setStandaloneController, compiledWiring, layoutSymmetry } = useProject();
  const {
    strips, gpioColors, hidden, setHidden, layers: vectorLayers, selStripId, selectedStripIds, selectStrip, toggleStripSel, renameStrip,
    previewPlaying, togglePreviewPlaying, enableLightPreview,
  } = state;
  const [groupings, writeGroupings] = useGroupings(projectId, strips);
  // The owner's first real edit in Arrange (a pattern dropped, a layer moved)
  // is what lets the lights follow. Opening Layout alone never touches the card.
  const [liveArmed, setLiveArmed] = useState(false);
  const update = useCallback((change, options) => {
    if (options?.history !== false) setLiveArmed(true);
    writeGroupings(change, options);
  }, [writeGroupings]);
  const grouping = activeGrouping(groupings);
  // Looks are stored as swatch ids. Everything that reads a look reads this copy, where each one is resolved.
  const resolved = useMemo(() => resolveGrouping(groupings, grouping), [groupings, grouping]);
  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  // Loose strips (in no layer) are listed in wire order, pin by pin.
  const wireOrder = useMemo(() => {
    const ordered = (gpioColors?.groups || []).flatMap(group => group.strips).filter(Boolean);
    const seen = new Set(ordered.map(strip => strip.id));
    return [...ordered, ...strips.filter(strip => !seen.has(strip.id))];
  }, [gpioColors, strips]);
  const pinOf = useMemo(() => {
    const pins = new Map();
    for (const group of gpioColors?.groups || []) for (const strip of group.strips) if (strip) pins.set(strip.id, group.output.pin);
    return pins;
  }, [gpioColors]);
  const unsorted = unsortedStripIds(grouping, wireOrder).map(id => stripById.get(id)).filter(Boolean);
  const selectedIds = useMemo(() => new Set([...(selectedStripIds || []), selStripId].filter(Boolean)), [selectedStripIds, selStripId]);

  const advancedStrip = selectedIds.size === 1 ? stripById.get([...selectedIds][0]) || null : null;
  const [layerSel, setLayerSel] = useState(() => new Set());
  const [renaming, setRenaming] = useState(null); // { kind: 'strip' | 'layer' | 'grouping', id }
  const [optionsTarget, setOptionsTarget] = useState(null); // { kind: 'layer', id }: Layer options is open
  // A strip's settings live in the Advanced fold, not a dialog. Bumping this opens the fold and scrolls it in.
  const [advancedReveal, setAdvancedReveal] = useState(0);
  // A GPIO chip in Arrange sends the owner to that strip's row in Wiring.
  const [wiringReveal, setWiringReveal] = useState(null); // { id, n }
  // A GPIO selected in Wiring: its settings take the place of the strip's Advanced fold.
  const [selectedPin, setSelectedPin] = useState(null);
  const showInWiring = stripId => {
    selectStrip?.(stripId);
    setWiringReveal(current => ({ id: stripId, n: (current?.n || 0) + 1 }));
    onMode?.('wiring');
  };
  const revealStripAdvanced = stripId => {
    if (stripId && !(selectedIds.size === 1 && selectedIds.has(stripId))) selectStrip?.(stripId);
    setAdvancedReveal(count => count + 1);
  };
  const [editingSwatch, setEditingSwatch] = useState(null); // a swatch id while Swatch options is open
  const [editingPlaced, setEditingPlaced] = useState(false); // while Placed look options is open
  const [editingSymmetry, setEditingSymmetry] = useState(false); // while Symmetry options is open
  const focusSymmetryAfter = useRef(false); // hand focus back to the Symmetry button once the box closes
  // A placed swatch adds an overlay to the open arrangement (lib/overlays.js);
  // the one selected is what the swatches, Edit and Off work on.
  const selectedOverlay = selectedOverlayIn(grouping, useSelectedOverlay());
  const placedLook = selectedOverlay?.picture || null;
  const key = closedKey(projectId, grouping.id);
  const [closedStore, setClosedStore] = useState(() => ({ key, set: readClosed(key) }));
  const closed = closedStore.key === key ? closedStore.set : readClosed(key);
  const setClosedIds = change => {
    const next = change(closed);
    writeClosed(key, next);
    setClosedStore({ key, set: next });
  };
  // Locks live beside the open arrangement in this browser, not in the project: a Set of row refs.
  // Locking a layer locks everything inside it (see isLocked).
  const locksKey = `lw_layout_layer_locks:${String(projectId || 'default')}:${grouping.id}`;
  const [lockStore, setLockStore] = useState(() => ({ key: locksKey, set: readClosed(locksKey) }));
  const locks = lockStore.key === locksKey ? lockStore.set : readClosed(locksKey);
  const locksRef = useRef(locks);
  locksRef.current = locks;
  const setLocksTo = next => {
    locksRef.current = next;
    writeClosed(locksKey, next);
    setLockStore({ key: locksKey, set: next });
  };
  const anchorRef = useRef(null); // the row a Shift-click range grows from
  const swipeRef = useRef(null); // a held swipe down the eye or lock column
  const [ctx, setCtx] = useState(null); // { x, y, ref, refs } while the right-click menu is open
  const [treeCollapsed, setTreeCollapsedState] = useState(readLayersCollapsed);
  const setTreeCollapsed = value => { setTreeCollapsedState(value); writeLayersCollapsed(value); };
  const [compsCollapsed, setCompsCollapsed] = useCompsCollapsed();
  // Comps folds only in Arrange: in Wiring its tabs are the way back to an arrangement.
  const compsFolded = compsCollapsed && mode === 'arrange';
  const [ledError, showLedError] = useTimedMessage();

  // "On the lights": the real strips show the frame the artwork is drawing, live,
  // while the owner arranges. Live frames only, never saved;
  // the card's own look comes back when it stops. These hooks sit before the
  // Wiring return, so `running` keeps the stream to Arrange.
  const card = useCardStatus({ enabled: true });
  const cardId = card.status?.cardId;
  // Frames follow this project's wiring: pause them while the card holds different pins or counts.
  const wiringGuard = useCardWiringGuard(card);
  const [liveWanted, setLiveWanted] = useState(false);
  const streamOwner = useLiveStreamOwner();
  const liveNow = useRef({ strips, compiledWiring });
  liveNow.current = { strips, compiledWiring };
  const liveAllowed = card.connected && Boolean(compiledWiring?.ok);
  const live = useLiveFrameStream({
    running: liveWanted && mode !== 'wiring' && liveAllowed && !wiringGuard.blocked,
    host: card.host || '', cardId, projectId,
    getFrame: () => layoutPhysicalFrame(liveFrameRef?.current, liveNow.current.strips, liveNow.current.compiledWiring),
  });
  useEffect(() => { if (streamOwner && streamOwner !== 'arrange') setLiveWanted(false); }, [streamOwner]);
  useEffect(() => { if (!liveWanted) releaseLiveStream('arrange'); }, [liveWanted]);
  useEffect(() => () => releaseLiveStream('arrange'), []);
  useEffect(() => { setLiveWanted(false); }, [projectId, cardId]);
  // Live follows the tab in front. Arrange live that is on when the owner opens
  // Wiring is handed to the wiring marker with no gap (WiringPanel takes it on
  // mount), and goes back to Arrange when the owner returns. Live that was off
  // stays off. The ref is set in the render that changes the tab, so the Wiring
  // panel sees it on its first render.
  const resumeArrange = useRef(false);
  const lastMode = useRef(mode);
  if (lastMode.current !== mode) {
    if (mode === 'wiring') resumeArrange.current = liveWanted;
    lastMode.current = mode;
  }
  useEffect(() => {
    if (mode === 'wiring') { setLiveWanted(false); return; }
    if (!resumeArrange.current) return;
    resumeArrange.current = false;
    switchLive(true);
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (liveWanted && !compiledWiring?.ok) setLiveWanted(false); }, [liveWanted, compiledWiring]);
  // A stream that fails says so and stands down: the key never claims the
  // strip is following when nothing is reaching it.
  const [liveProblem, setLiveProblem] = useState('');
  useEffect(() => {
    const problem = liveStreamProblem(live);
    if (!problem || !liveWanted) return;
    setLiveProblem(problem);
    setLiveWanted(false);
    showLedError(`The lights are not following: ${problem}.`);
  }, [live, liveWanted, showLedError]);
  const liveReason = !card.connected
    ? 'Connect the card to see this on the strips.'
    : !compiledWiring?.ok ? 'The wiring is not complete yet, so the lights cannot follow it.' : '';
  const [refusal, setRefusal] = useLightsRefusal(liveReason);
  const switchLive = on => {
    setLiveProblem('');
    if (on) {
      claimLiveStream('arrange');
      // The lights keep moving only while the preview does: start it, and a pause holds the last frame.
      if (!previewPlaying) togglePreviewPlaying();
    }
    setLiveWanted(on);
  };
  // In Arrange with a card connected the strip plays what the artwork shows by
  // itself from the owner's first edit, as choosing a pattern in Layout always did. The owner can turn it
  // off, and that choice is remembered in this browser.
  const [liveOff, setLiveOffState] = useState(() => {
    try { return window.localStorage.getItem('lw_layout_arrange_live') === '0'; } catch { return false; }
  });
  const setLiveOff = off => {
    setLiveOffState(off);
    try { window.localStorage.setItem('lw_layout_arrange_live', off ? '0' : '1'); } catch { /* Kept for this visit. */ }
  };
  const chooseLive = on => {
    if (on && liveReason) { setRefusal({ text: liveReason }); return; }
    setLiveOff(!on);
    switchLive(on);
  };
  const autoLive = liveArmed && mode !== 'wiring' && liveAllowed && !liveOff && !liveWanted && !liveProblem && !streamOwner && live?.state !== 'stopping';
  useEffect(() => { if (autoLive) switchLive(true); }, [autoLive]); // eslint-disable-line react-hooks/exhaustive-deps
  const panelRef = useRef(null);

  // Arrangement tabs. Every tab keeps at least TAB_MIN_PX; tabs that cannot fit go
  // into the overflow menu, from the end of the list, never the open one.
  const arrangements = groupings.groupings;
  const arrangementCount = arrangements.length;
  const openIndex = Math.max(0, arrangements.findIndex(item => item.id === grouping.id));
  const [hiddenCount, setHiddenCount] = useState(0);
  // How many playlist entries play on each arrangement. Shown as `▸N` on the tab.
  const playlistEntries = standaloneController?.playlist;
  const useCounts = useMemo(() => arrangementUseCounts(playlistEntries, groupings), [playlistEntries, groupings]);
  const usesKey = arrangements.map(item => useCounts.get(item.id) || 0).join(',');
  const [hideUses, setHideUses] = useState(false);
  const [menu, setMenu] = useState(null); // null | 'more' | 'overflow' | 'ctx' | 'kal'
  const [kalMenu, setKalMenu] = useState(null); // { layerId, x, y } while a Kaleidoscope's tag menu is open
  // A comp is the open arrangement played from the playlist, by reference: the
  // entry holds only the arrangement's id, so tuning it here tunes the comp.
  const inPlaylist = playlistContainsComp(playlistEntries, grouping.id);
  const toggleComp = () => {
    setMenu(null);
    setStandaloneController(previous => withCompInController(previous, grouping, !inPlaylist, { groupingIds: arrangements.map(item => item.id) }));
  };
  const tabsRef = useRef(null);
  const shellRef = useRef(null);
  const menuListRef = useRef(null);
  const tabFocusRef = useRef(null);
  const fitRef = useRef(null);
  // Deleting an arrangement also moves the playlist entries that played on it.
  const deleteArrangement = target => {
    const fallback = arrangements.find(item => item.id !== target.id);
    const used = fallback ? useCounts.get(target.id) || 0 : 0;
    const note = used ? ` ${used} playlist ${used === 1 ? 'entry' : 'entries'} will play on ${fallback.name} instead.` : '';
    if (!window.confirm(`Delete the arrangement "${target.name}"? The strips themselves stay.${note}`)) return;
    update(current => removeGrouping(current, target.id));
    if (used) {
      setStandaloneController(previous => {
        const list = previous?.playlist;
        const repointed = repointPlaylistArrangement(list, target.id, fallback.id);
        return repointed === list ? previous : { ...previous, playlist: repointed };
      });
    }
  };
  const hiddenN = Math.min(hiddenCount, Math.max(0, arrangementCount - 1));
  const shownIndexes = useMemo(() => {
    const all = arrangements.map((_item, index) => index);
    if (!hiddenN) return all;
    const keep = arrangementCount - hiddenN;
    return openIndex < keep ? all.slice(0, keep) : [...all.slice(0, keep - 1), openIndex];
  }, [arrangements, arrangementCount, hiddenN, openIndex]);
  const hiddenArrangements = arrangements.filter((_item, index) => !shownIndexes.includes(index));
  const tabsKey = `${arrangements.map(item => `${item.id}:${item.name}`).join('|')}#${grouping.id}#${mode}#${compsFolded}#${usesKey}`;
  fitRef.current = () => {
    const row = tabsRef.current;
    if (!row) return;
    const fixed = [...row.querySelectorAll('[data-arr-fixed]')].reduce((sum, element) => sum + element.offsetWidth, 0);
    const available = row.clientWidth - fixed;
    // Order of giving way: tabs shrink to their minimum, then the counts go,
    // then tabs move into the overflow menu. Arithmetic only, no trial render.
    const withCounts = arrangements.reduce((sum, item) => sum + TAB_MIN_PX + (useCounts.get(item.id) ? USES_PX : 0), 0);
    const hide = withCounts > available;
    let next = 0;
    if (arrangementCount * TAB_MIN_PX > available) {
      next = arrangementCount - Math.max(1, Math.floor((available - OVERFLOW_PX) / TAB_MIN_PX));
    }
    next = Math.max(0, Math.min(next, arrangementCount - 1));
    setHideUses(current => (current === hide ? current : hide));
    setHiddenCount(current => (current === next ? current : next));
  };
  useLayoutEffect(() => { fitRef.current?.(); }, [tabsKey]);
  useEffect(() => {
    const row = tabsRef.current;
    if (!row || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => fitRef.current?.());
    observer.observe(row);
    return () => observer.disconnect();
  }, [mode, compsFolded]);
  useEffect(() => {
    const id = tabFocusRef.current;
    if (!id) return;
    tabFocusRef.current = null;
    (panelRef.current || shellRef.current)?.querySelector(id === 'wiring' ? '[data-testid="mode-wiring"]' : id === 'arrange' ? '[data-testid="mode-arrange-tab"]' : `[data-testid="grouping-${id}"]`)?.focus();
  });
  const openerOf = kind => (kind === 'ctx'
    ? (ctx ? panelRef.current?.querySelector(`[data-layer-ref="${ctx.ref}"]`) : null)
    : kind === 'kal'
      ? (kalMenu ? panelRef.current?.querySelector(`[data-testid="layer-kaleidoscope-${kalMenu.layerId}"]`) : null)
      : panelRef.current?.querySelector(`[data-arr-menu-button="${kind}"]`));
  const closeMenu = returnFocus => {
    const kind = menu;
    setMenu(null);
    if (returnFocus && kind) openerOf(kind)?.focus();
  };
  useEffect(() => {
    if (!menu) return undefined;
    menuListRef.current?.querySelector('[role="menuitem"]')?.focus();
    const onDown = event => { if (!event.target.closest?.('[data-arr-menu]')) setMenu(null); };
    const onKey = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setMenu(null);
      openerOf(menu)?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); };
  }, [menu]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusAfterRef = useRef(null);
  const focusSwatchAfter = useRef(null);
  const focusPlacedAfter = useRef(null); // a placed swatch id, or 'edit', to focus once Placed look options closes
  // A pattern swatch dragged from the Pattern panel onto a row, and the rows whose pattern just landed.
  const [recent, pushRecent] = useRecentPatterns();
  const [swatchDrag, setSwatchDrag] = useState(null); // { swatchId, label, gradient, placed, x, y, rowRef, effective, also }
  const [landed, setLanded] = useState({}); // ref -> { phase, gradient }, for LANDED_MS
  const swatchPending = useRef(null);
  const swatchSuppressClick = useRef(false);
  const landTimers = useRef(new Map());
  const swatchDragging = Boolean(swatchDrag);
  const landToken = useRef(0);
  // Tell the canvas which strips a held swatch would change, so it can draw a halo on them.
  const hoverKey = swatchDrag?.stripIds?.length ? `${swatchDrag.gradient || ''}|${swatchDrag.stripIds.join(',')}` : '';
  useEffect(() => {
    onPatternDrop?.(hoverKey ? { hoverStripIds: swatchDrag.stripIds, gradient: swatchDrag.gradient || '' } : null);
  }, [hoverKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { onPatternDrop?.(null); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const timers = landTimers.current;
    return () => { timers.forEach(timer => window.clearTimeout(timer)); timers.clear(); };
  }, []);
  useEffect(() => () => swatchPending.current?.hold?.stop(), []);
  // Escape puts a lifted swatch back.
  useEffect(() => {
    if (!swatchDragging) return undefined;
    const onKey = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (swatchPending.current) swatchPending.current.cancelled = true;
      setSwatchDrag(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [swatchDragging]);
  const seededFor = useRef(new Set());
  const trashRef = useRef(null);
  const overTrash = point => {
    const box = trashRef.current?.getBoundingClientRect();
    return Boolean(box && point && point.x >= box.left && point.x <= box.right && point.y >= box.top && point.y <= box.bottom);
  };
  const actions = () => actionsRef?.current || {};

  // The tree, flattened once: where each node sits, and which rows show.
  const rows = useMemo(() => flattenGrouping(grouping), [grouping]);
  const tints = useMemo(() => arrangeTints(grouping, strips, gpioColors), [grouping, strips, gpioColors]);
  // The separately playing parts: players, strips with their own look, and strips in no layer. A card plays about 12.
  const partsMap = useMemo(() => compileGroupingMap(resolved, strips), [resolved, strips]);
  // Exactly the parts a save would send (lib/cardArrangement.js), mirrors and
  // source lines included, when the wiring compiles; the layer count otherwise.
  const cardFit = useMemo(() => arrangementCardFit({ groupings, groupingId: grouping.id, compiled: compiledWiring }), [groupings, grouping.id, compiledWiring]);
  const partsPlaying = compiledWiring?.ok ? cardFit.parts : partsMap.players.length + partsMap.stripPlayers.length
    + partsMap.kaleidoscopes.reduce((sum, entry) => sum + entry.parts.length, 0)
    + partsMap.unsorted.filter(id => !partsMap.stripPlayers.some(entry => entry.stripId === id)).length;
  const partsProblem = compiledWiring?.ok ? cardFit.problem : null;
  const partsOver = Boolean(partsProblem) || partsPlaying > PARTS_AT_ONCE;
  const info = useMemo(() => {
    const map = new Map();
    for (const row of rows) map.set(row.type === 'layer' ? layerRef(row.layer.id) : stripRef(row.stripId), { parentId: row.parentId ?? null, depth: row.depth, row });
    for (const strip of unsorted) map.set(stripRef(strip.id), { parentId: null, depth: 0, unsorted: true });
    return map;
  }, [rows, unsorted]);
  const visible = useMemo(() => {
    const shown = [];
    let hideBelow = null;
    for (const row of rows) {
      if (hideBelow !== null && row.depth > hideBelow) continue;
      hideBelow = null;
      shown.push(row);
      if (row.type === 'layer' && closed.has(row.layer.id)) hideBelow = row.depth;
    }
    return shown;
  }, [rows, closed]);
  const rowRef = row => (row.type === 'layer' ? layerRef(row.layer.id) : stripRef(row.stripId));
  const orderedRefs = useMemo(() => [...rows.map(rowRef), ...unsorted.map(strip => stripRef(strip.id))], [rows, unsorted]);

  const layerPath = layerId => {
    const names = [];
    for (let id = layerId; id; id = info.get(layerRef(id))?.parentId) names.unshift(findLayer(grouping, id)?.name || '');
    return names.join(' / ');
  };
  const childRefs = parentId => (parentId ? findLayer(grouping, parentId)?.children : grouping.layers)?.map(nodeRef) ?? [];
  const ancestorLayerIds = ref => {
    const out = [];
    for (let id = info.get(ref)?.parentId; id; id = info.get(layerRef(id))?.parentId) out.push(id);
    return out;
  };
  // A row is locked by its own lock or by any layer around it.
  const isLocked = ref => locks.has(ref) || ancestorLayerIds(ref).some(id => locks.has(layerRef(id)));
  const stripIdsOfRef = ref => (isLayerRef(ref) ? stripIdsIn(findLayer(grouping, idOfRef(ref))) : [idOfRef(ref)]);
  // The rows with no row above them that is also in the list.
  const topRefs = refs => refs.filter(ref => !ancestorLayerIds(ref).some(id => refs.includes(layerRef(id))));
  const layerIdsInside = layerId => {
    const out = [];
    const walk = layer => { for (const child of layer.children) if (!child.stripId) { out.push(child.id); walk(child); } };
    const layer = findLayer(grouping, layerId);
    if (layer) walk(layer);
    return out;
  };

  const liveLayerSel = useMemo(() => [...layerSel].filter(id => findLayer(grouping, id)), [layerSel, grouping]); // eslint-disable-line react-hooks/exhaustive-deps
  const stripIsSelected = id => selectedIds.has(id) && !ancestorLayerIds(stripRef(id)).some(ancestor => layerSel.has(ancestor));
  // Everything selected, without a strip that is already inside a selected layer.
  const selectionRefs = () => orderedRefs.filter(ref => (isLayerRef(ref) ? liveLayerSel.includes(idOfRef(ref)) : stripIsSelected(idOfRef(ref))));
  // Dragging a selected row takes the whole selection, in listed order. A locked row does not move.
  const dragIdsFor = ref => () => {
    if (isLocked(ref)) return [];
    const selection = topRefs(selectionRefs());
    const ids = selection.includes(ref) && selection.length > 1 ? selection : [ref];
    return ids.filter(id => !isLocked(id));
  };
  // The rows as listed on screen, open layers only, then the loose strips.
  const visibleRefs = [...visible.map(rowRef), ...unsorted.map(strip => stripRef(strip.id))];
  // What the keyboard and the right-click menu act on: the selection when the row is in it, else the row.
  const actRefs = ref => {
    const selection = topRefs(selectionRefs());
    return selection.includes(ref) ? selection : [ref];
  };

  // A comp nobody has arranged yet starts as one layer per GPIO pin, once, so
  // every project opens with the By GPIO comp ready to use. A layer whose strips
  // are exactly one artwork layer's takes that layer's name. Without pins yet,
  // imported artwork gives one layer per vector layer instead. An Empty comp is
  // marked seeded when it is made, so it is never filled.
  useEffect(() => {
    if (grouping.layers.length || grouping.seeded || !strips.length || seededFor.current.has(grouping.id)) return;
    const vectorOf = strip => svgLayerStripId(strip) ?? strip.sourceLayerId ?? null;
    const vectorName = new Map((vectorLayers || []).map(vector => [vector.layerId, vector.name]));
    const vectorCount = new Map();
    for (const strip of strips) { const key = vectorOf(strip); if (key != null) vectorCount.set(key, (vectorCount.get(key) || 0) + 1); }
    const byStrip = new Map(strips.map(strip => [strip.id, strip]));
    let buckets = pinBuckets().map(bucket => {
      const keys = new Set(bucket.stripIds.map(id => vectorOf(byStrip.get(id) || {})));
      const [only] = keys;
      const named = keys.size === 1 && only != null && vectorName.get(only) && vectorCount.get(only) === bucket.stripIds.length;
      return named ? { ...bucket, name: vectorName.get(only) } : bucket;
    });
    if (!buckets.length) {
      buckets = (vectorLayers || [])
        .map(vector => ({ name: vector.name, stripIds: wireOrder.filter(strip => vectorOf(strip) === vector.layerId).map(strip => strip.id) }))
        .filter(bucket => bucket.stripIds.length);
    }
    if (!buckets.length) return;
    seededFor.current.add(grouping.id);
    // Filling a comp nobody has arranged is not the owner's edit: no Undo step.
    update(current => seedGrouping(current, grouping.id, buckets), { history: false });
  }, [grouping.id, grouping.layers.length, grouping.seeded, strips, vectorLayers, wireOrder, gpioColors]); // eslint-disable-line react-hooks/exhaustive-deps

  // Escape or Done in Swatch options hands focus back to the swatch that was edited.
  useEffect(() => {
    const id = focusSwatchAfter.current;
    if (!id || editingSwatch) return;
    focusSwatchAfter.current = null;
    panelRef.current?.querySelector(`[data-swatch-id="${id}"]`)?.focus();
  });

  // Escape or Done in Placed look options hands focus back to the swatch or the Edit button that opened it.
  useEffect(() => {
    const id = focusPlacedAfter.current;
    if (!id || editingPlaced) return;
    focusPlacedAfter.current = null;
    const panel = panelRef.current;
    const target = id === 'edit' ? panel?.querySelector('[data-testid="placed-edit"]')
      : id.startsWith('row:') ? panel?.querySelector(`[data-testid="overlay-row-${id.slice(4)}"]`)
      : panel?.querySelector(`[data-testid="placed-swatch-${id}"]`);
    (target || panel?.querySelector('[data-testid^="placed-swatch-"]'))?.focus();
  });

  // Escape or Done in Symmetry options hands focus back to the arrangement menu button.
  useEffect(() => {
    if (!focusSymmetryAfter.current || editingSymmetry) return;
    focusSymmetryAfter.current = false;
    panelRef.current?.querySelector('[data-testid="grouping-menu"]')?.focus();
  });

  useEffect(() => {
    const ref = focusAfterRef.current;
    if (!ref) return;
    focusAfterRef.current = null;
    panelRef.current?.querySelector(`[data-layer-ref="${ref}"]`)?.focus();
  });

  // A strip chosen on the artwork: open the layers around it and bring its row into view.
  useEffect(() => {
    if (!selStripId || !stripById.has(selStripId) || selectedIds.size !== 1 || !stripIsSelected(selStripId)) return undefined;
    const closedAround = ancestorLayerIds(stripRef(selStripId)).filter(id => closed.has(id));
    if (closedAround.length) setClosedIds(current => { const next = new Set(current); closedAround.forEach(id => next.delete(id)); return next; });
    const frame = window.requestAnimationFrame(() => {
      panelRef.current?.querySelector(`[data-layer-ref="${stripRef(selStripId)}"]`)?.scrollIntoView?.({ block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selStripId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A swipe down the eye or lock column never outlives the panel.
  useEffect(() => {
    const swipe = swipeRef;
    return () => swipe.current?.stop?.();
  }, []);

  const openLayer = layerId => { if (closed.has(layerId)) setClosedIds(current => { const next = new Set(current); next.delete(layerId); return next; }); };

  const { drag, handlers, suppressClickRef } = usePointerDrag({
    disabled: Boolean(renaming),
    // A finger held on a row and lifted without moving opens the row's menu where it was held.
    onHoldRelease: (element, event) => {
      const ref = element?.dataset?.layerRef;
      if (ref) openContext({ preventDefault() {}, clientX: event.clientX, clientY: event.clientY }, ref);
    },
    getScroller: () => panelRef.current?.querySelector('.lyr-scroll'),
    // Holding a dragged row over a closed layer for a moment opens it, so the drop can go inside.
    hoverKey: drop => (drop.kind === 'move' && drop.mode === 'into' && closed.has(idOfRef(drop.targetRef)) ? drop.targetRef : null),
    onHoverOpen: ref => openLayer(idOfRef(ref)),
    resolve: (kind, refs, x, y) => {
      const element = document.elementFromPoint(x, y);
      if (!element || !panelRef.current?.contains(element)) return null;
      if (element.closest('[data-layer-trash]')) return { kind: 'trash' };
      if (element.closest('[data-layer-new]')) return { kind: 'new' };
      if (element.closest('[data-layer-unsorted]')) return { kind: 'unsorted' };
      if (element.closest('[data-layer-inert]')) return null;
      const rowElement = element.closest('[data-layer-ref]');
      if (rowElement) {
        const ref = rowElement.dataset.layerRef;
        const node = info.get(ref);
        if (!node) return null;
        const box = rowElement.getBoundingClientRect();
        const fraction = (y - box.top) / (box.height || 1);
        const layer = isLayerRef(ref);
        const mode = layer ? (fraction < 0.3 ? 'before' : fraction > 0.7 ? 'after' : 'into') : (fraction < 0.5 ? 'before' : 'after');
        if (mode === 'into') return { kind: 'move', parentId: idOfRef(ref), beforeRef: null, targetRef: ref, lineRef: ref, mode, depth: node.depth + 1 };
        if (mode === 'before') return { kind: 'move', parentId: node.parentId, beforeRef: ref, targetRef: ref, lineRef: ref, mode, depth: node.depth };
        const siblings = childRefs(node.parentId);
        const next = siblings.slice(siblings.indexOf(ref) + 1).find(sibling => !refs.includes(sibling)) ?? null;
        // After an open layer means after everything inside it: draw the line under its last visible row.
        let lineRef = ref;
        const at = visible.findIndex(row => rowRef(row) === ref);
        if (layer && at >= 0) {
          let last = at;
          while (visible[last + 1] && visible[last + 1].depth > node.depth) last += 1;
          lineRef = rowRef(visible[last]);
        }
        return { kind: 'move', parentId: node.parentId, beforeRef: next, targetRef: ref, lineRef, mode, depth: node.depth };
      }
      if (element.closest('[data-layer-tail]') || element.closest('.lyr-scroll')) return { kind: 'tail' };
      return null;
    },
    allows: (kind, refs, drop, mods = {}) => {
      const allStrips = refs.every(ref => !isLayerRef(ref));
      // Option/Alt: layers are copied to the drop position (a copy has no strips), strips are moved.
      if (mods.alt && refs.some(isLayerRef) && (drop.kind === 'move' || drop.kind === 'tail')) {
        if (drop.kind === 'tail') return refs.every(isLayerRef);
        if (drop.mode === 'into' && refs.includes(drop.targetRef)) return false;
        if (drop.parentId != null && isLocked(layerRef(drop.parentId))) return false;
        return drop.parentId != null || refs.every(isLayerRef);
      }
      if (drop.kind === 'move' && drop.parentId != null && isLocked(layerRef(drop.parentId))) return false;
      // The bin deletes layers (their strips go back to Loose strips) and takes strips out of their layer.
      if (drop.kind === 'trash') return refs.some(ref => !isLocked(ref) && (isLayerRef(ref) || info.get(ref)?.parentId));
      if (drop.kind === 'new') return allStrips;
      if (drop.kind === 'unsorted') return allStrips && canMoveNodes(grouping, refs, { parentId: null, beforeRef: null });
      if (drop.kind === 'tail') return refs.every(isLayerRef) && canMoveNodes(grouping, refs, { parentId: null, beforeRef: null });
      if (refs.includes(drop.targetRef)) return false;
      if (drop.parentId == null && !refs.every(isLayerRef)) return false;
      if (drop.parentId != null) {
        const parents = [drop.parentId, ...ancestorLayerIds(layerRef(drop.parentId))];
        if (refs.some(ref => isLayerRef(ref) && parents.includes(idOfRef(ref)))) return false;
      }
      return canMoveNodes(grouping, refs, { parentId: drop.parentId, beforeRef: drop.beforeRef });
    },
    commit: (kind, refs, drop, mods = {}) => {
      if (mods.alt && refs.some(isLayerRef) && (drop.kind === 'move' || drop.kind === 'tail')) {
        if (drop.kind === 'move' && drop.parentId) openLayer(drop.parentId);
        copyRowsTo(refs, drop.kind === 'move' ? { parentId: drop.parentId, beforeRef: drop.beforeRef } : { parentId: null, beforeRef: null });
        return;
      }
      if (drop.kind === 'trash') { trashRows(refs); return; }
      if (drop.kind === 'new') {
        update(current => {
          const made = addLayer(current, grouping.id, { refs });
          if (made.layerId) setRenaming({ kind: 'layer', id: made.layerId });
          return made.state;
        });
        return;
      }
      if (drop.kind === 'unsorted') { update(current => moveNodes(current, grouping.id, refs, { parentId: null, beforeRef: null })); return; }
      if (drop.kind === 'tail') { update(current => moveNodes(current, grouping.id, refs, { parentId: null, beforeRef: null })); return; }
      if (drop.parentId) openLayer(drop.parentId);
      update(current => moveNodes(current, grouping.id, refs, { parentId: drop.parentId, beforeRef: drop.beforeRef }));
    },
  });
  const dropSlot = useRowShift(drag, () => panelRef.current);

  const nudge = (ref, direction) => {
    const node = info.get(ref);
    if (!node || node.unsorted || isLocked(ref)) return;
    const siblings = childRefs(node.parentId);
    const index = siblings.indexOf(ref);
    if (index < 0 || !siblings[index + direction]) return;
    const beforeRef = direction < 0 ? siblings[index - 1] : siblings[index + 2] ?? null;
    focusAfterRef.current = ref;
    update(current => moveNodes(current, grouping.id, [ref], { parentId: node.parentId, beforeRef }));
  };

  // Selecting a layer selects its strips on the canvas too.
  const selectLayer = (layerId, additive) => {
    const next = additive ? new Set(liveLayerSel) : new Set();
    if (additive && next.has(layerId)) next.delete(layerId); else next.add(layerId);
    setLayerSel(next);
    const ids = new Set();
    for (const id of next) { const layer = findLayer(grouping, id); if (layer) for (const stripId of stripIdsIn(layer)) ids.add(stripId); }
    selectStrips?.([...ids]);
  };
  const selectStripRow = (stripId, additive) => {
    setLayerSel(new Set());
    if (additive) toggleStripSel(stripId); else selectStrip(stripId);
  };
  // Any mix of layers and strips: the layers are selected, and every strip involved on the canvas.
  const applySelection = refs => {
    setLayerSel(new Set(refs.filter(isLayerRef).map(idOfRef)));
    selectStrips?.([...new Set(refs.flatMap(stripIdsOfRef))]);
  };
  const selectOnly = ref => { if (isLayerRef(ref)) selectLayer(idOfRef(ref), false); else selectStripRow(idOfRef(ref), false); };
  // Shift: every row from the anchor to this one, layers and strips alike.
  const rangeSelect = (from, to) => {
    const a = visibleRefs.indexOf(from);
    const b = visibleRefs.indexOf(to);
    if (a < 0 || b < 0) return;
    applySelection(visibleRefs.slice(Math.min(a, b), Math.max(a, b) + 1));
  };
  // Click selects one row; Cmd/Ctrl-click toggles it; Shift-click selects the range from the last clicked row.
  const pickRow = (ref, event) => {
    if (suppressClickRef.current) return;
    selectOverlay(null); // a row and an overlay are not worked on at once
    if (event.shiftKey && visibleRefs.includes(anchorRef.current)) { rangeSelect(anchorRef.current, ref); return; }
    if (event.metaKey || event.ctrlKey) {
      const current = topRefs(selectionRefs());
      applySelection(current.includes(ref) ? current.filter(item => item !== ref) : [...current, ref]);
    } else selectOnly(ref);
    anchorRef.current = ref;
  };
  const clearSelection = () => {
    if (!liveLayerSel.length && !selectedIds.size) return;
    applySelection([]);
    anchorRef.current = null;
  };

  const deleteLayers = ids => {
    const doomed = ids.filter(id => !isLocked(layerRef(id)) && !ancestorLayerIds(layerRef(id)).some(ancestor => ids.includes(ancestor)));
    if (!doomed.length) return;
    update(current => doomed.reduce((next, id) => removeLayer(next, grouping.id, id), current));
    setLayerSel(new Set());
  };

  // Wraps the rows (the selection by default) in a new layer at the first row's position.
  const newLayer = override => {
    const picked = topRefs(override || selectionRefs()).filter(ref => !isLocked(ref));
    let parentId = null;
    let beforeRef = null;
    if (picked.length) {
      const first = info.get(picked[0]);
      parentId = first?.unsorted ? null : first?.parentId ?? null;
      if (first && !first.unsorted) {
        const siblings = childRefs(parentId);
        beforeRef = siblings.slice(siblings.indexOf(picked[0]) + 1).find(sibling => !picked.includes(sibling)) ?? null;
      }
    }
    update(current => {
      const made = addLayer(current, grouping.id, { parentId, refs: picked, beforeRef });
      if (made.layerId) { setRenaming({ kind: 'layer', id: made.layerId }); setLayerSel(new Set([made.layerId])); }
      return made.state;
    });
    if (parentId) openLayer(parentId);
  };
  const newSublayer = () => {
    if (liveLayerSel.length !== 1) return;
    const parentId = liveLayerSel[0];
    openLayer(parentId);
    update(current => {
      const made = addLayer(current, grouping.id, { parentId });
      if (made.layerId) setRenaming({ kind: 'layer', id: made.layerId });
      return made.state;
    });
  };

  const pinBuckets = () => (gpioColors?.groups || [])
    .map(group => ({ name: `GPIO ${group.output.pin}`, stripIds: group.strips.filter(Boolean).map(strip => strip.id) }))
    .filter(bucket => bucket.stripIds.length);
  const seedByPin = () => {
    const buckets = pinBuckets();
    if (buckets.length) update(current => seedGrouping(current, grouping.id, buckets));
  };

  const toggleOpen = layerId => setClosedIds(current => { const next = new Set(current); if (next.has(layerId)) next.delete(layerId); else next.add(layerId); return next; });

  const dropAttr = ref => {
    if (!drag?.allowed || drag.drop?.kind !== 'move') return undefined;
    if (drag.drop.mode === 'into') return drag.drop.targetRef === ref ? 'into' : undefined;
    return drag.drop.lineRef === ref ? drag.drop.mode : undefined;
  };
  const dropDepth = ref => (drag?.allowed && drag.drop?.kind === 'move' && drag.drop.mode !== 'into' && drag.drop.lineRef === ref ? drag.drop.depth : undefined);

  const focusRow = ref => panelRef.current?.querySelector(`[data-layer-ref="${ref}"]`)?.focus();
  // Up and Down move focus; with Shift the selection grows from the anchor to the row reached.
  const stepFocus = (ref, step, extend) => {
    const at = visibleRefs.indexOf(ref);
    const next = visibleRefs[at + step];
    if (at < 0 || !next) return;
    focusRow(next);
    if (!extend) return;
    const from = visibleRefs.includes(anchorRef.current) ? anchorRef.current : ref;
    anchorRef.current = from;
    rangeSelect(from, next);
  };

  const startRename = ref => {
    if (isLocked(ref)) return;
    setRenaming({ kind: isLayerRef(ref) ? 'layer' : 'strip', id: idOfRef(ref) });
  };
  const openOptions = ref => {
    if (isLocked(ref)) return;
    if (isLayerRef(ref)) setOptionsTarget({ kind: 'layer', id: idOfRef(ref) });
    else revealStripAdvanced(idOfRef(ref));
  };

  // ---- eye and lock columns
  const rowHidden = ref => { const ids = stripIdsOfRef(ref); return ids.length > 0 && ids.every(id => hidden?.[id]); };
  const setRowHidden = (ref, value) => {
    const ids = stripIdsOfRef(ref);
    if (ids.length) setHidden(current => { const next = { ...current }; for (const id of ids) next[id] = value; return next; });
  };
  // Hide others: everything but these rows is hidden. Doing it again shows everything.
  const soloRows = refs => {
    const mine = new Set(refs.flatMap(stripIdsOfRef));
    if (!mine.size) return;
    const alreadySolo = strips.every(strip => Boolean(hidden?.[strip.id]) === !mine.has(strip.id));
    setHidden(() => Object.fromEntries(strips.map(strip => [strip.id, alreadySolo ? false : !mine.has(strip.id)])));
  };
  const lockedAround = ref => ancestorLayerIds(ref).some(id => locksRef.current.has(layerRef(id)));
  const setRowsLocked = (refs, value) => {
    const next = new Set(locksRef.current);
    for (const ref of refs) { if (value) next.add(ref); else next.delete(ref); }
    setLocksTo(next);
  };
  const swipeApply = (column, ref, value) => {
    if (column === 'eye') setRowHidden(ref, value);
    else if (!lockedAround(ref)) setRowsLocked([ref], value);
  };
  const swipeEnter = (column, ref) => {
    const swipe = swipeRef.current;
    if (!swipe || swipe.column !== column || swipe.seen.has(ref)) return;
    swipe.seen.add(ref);
    swipeApply(column, ref, swipe.value);
  };
  const stopSwipe = () => { swipeRef.current?.stop?.(); swipeRef.current = null; };
  // Pointer down on an eye or a lock sets it, and holding the button while moving over the others sets them the same way.
  // Option/Alt on an eye is Hide others instead.
  const startSwipe = (event, column, ref) => {
    if (event.button !== 0) return;
    stopSwipe();
    if (column === 'eye' && event.altKey) { soloRows([ref]); return; }
    if (column === 'lock' && lockedAround(ref)) return;
    const value = column === 'eye' ? !rowHidden(ref) : !locksRef.current.has(ref);
    swipeApply(column, ref, value);
    const onMove = moveEvent => {
      const cell = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest?.('[data-swipe-ref]');
      if (cell && cell.dataset.swipeColumn === column) swipeEnter(column, cell.dataset.swipeRef);
    };
    const onUp = () => stopSwipe();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    swipeRef.current = {
      column, value, seen: new Set([ref]),
      stop: () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      },
    };
  };
  // A click with no pointer press before it (the keyboard) toggles; a mouse press already did.
  const eyeButton = (ref, id, name, off, titleOff, titleOn) => (
    <button type="button" className="lyr-eye" data-no-drag data-swipe-ref={ref} data-swipe-column="eye" data-testid={`layer-eye-${id}`}
            aria-label={`${off ? 'Show' : 'Hide'} ${name}`} title={off ? titleOff : titleOn}
            onPointerDown={event => startSwipe(event, 'eye', ref)} onPointerEnter={() => swipeEnter('eye', ref)}
            onClick={event => { event.stopPropagation(); if (event.detail === 0) setRowHidden(ref, !rowHidden(ref)); }}>
      {off ? Icon.eyeOff : Icon.eye}
    </button>
  );
  const lockButton = (ref, id, name) => {
    const own = locks.has(ref);
    const inherited = !own && lockedAround(ref);
    return (
      <button type="button" className={`lyr-lock${own ? ' is-locked' : inherited ? ' is-inherited' : ''}`} data-no-drag
              data-swipe-ref={ref} data-swipe-column="lock" data-testid={`layer-lock-${id}`}
              aria-pressed={own || inherited} aria-disabled={inherited || undefined}
              aria-label={`${own ? 'Unlock' : 'Lock'} ${name}`} title={inherited ? 'Locked by the layer around it' : own ? 'Unlock' : 'Lock'}
              onPointerDown={event => startSwipe(event, 'lock', ref)} onPointerEnter={() => swipeEnter('lock', ref)}
              onClick={event => { event.stopPropagation(); if (event.detail === 0 && !inherited) setRowsLocked([ref], !own); }}>
        {LayersLockIcon}
      </button>
    );
  };

  // ---- actions on rows, shared by drag, the menu and the keyboard
  // Copies the layers (structure and patterns, no strips) to a place; strips among the rows are moved there.
  const copyRowsTo = (refs, place) => {
    const picked = topRefs(refs);
    const layerIds = picked.filter(isLayerRef).map(idOfRef);
    const moving = picked.filter(ref => !isLayerRef(ref));
    let made = [];
    update(current => {
      let next = current;
      made = [];
      for (const id of layerIds) {
        const copy = duplicateLayer(next, grouping.id, id);
        if (copy.layerId) { next = copy.state; made.push(copy.layerId); }
      }
      return made.length ? moveNodes(next, grouping.id, [...made.map(layerRef), ...moving], place) : current;
    });
    if (made.length) applySelection(made.map(layerRef));
  };
  const duplicateLayers = refs => {
    const ids = topRefs(refs).filter(isLayerRef).map(idOfRef);
    let made = [];
    update(current => {
      let next = current;
      made = [];
      for (const id of ids) {
        const copy = duplicateLayer(next, grouping.id, id);
        if (copy.layerId) { next = copy.state; made.push(copy.layerId); }
      }
      return next;
    });
    if (made.length) applySelection(made.map(layerRef));
  };
  // Out of the layer they are in, one level up, right after it.
  const releaseRows = refs => {
    const rows = topRefs(refs).filter(ref => !isLocked(ref) && info.get(ref)?.parentId);
    if (rows.length) update(current => releaseNodes(current, grouping.id, rows));
  };
  const deleteRows = refs => deleteLayers(refs.filter(isLayerRef).map(idOfRef));
  // Rows dropped on the bin: layers are deleted, strips leave their layer. One Undo step.
  const trashRows = refs => {
    const free = topRefs(refs).filter(ref => !isLocked(ref));
    const layerIds = free.filter(isLayerRef).map(idOfRef);
    const strips = free.filter(ref => !isLayerRef(ref) && info.get(ref)?.parentId);
    update(current => {
      const released = strips.length ? releaseNodes(current, grouping.id, strips) : current;
      return layerIds.reduce((next, id) => removeLayer(next, grouping.id, id), released);
    });
    setLayerSel(new Set());
  };

  // ---- Kaleidoscope: one footer button and one menu item do the right thing for the selection
  // Remove when exactly one Kaleidoscope is picked; make a plain layer into one; wrap several
  // rows (layers become groups, strips go in as they are); add an empty one when nothing is picked.
  // Null when everything picked is locked.
  const kaleidoscopeActionFor = refs => {
    const picked = topRefs(refs);
    const free = picked.filter(ref => !isLocked(ref));
    if (picked.length && !free.length) return null;
    if (free.length === 1 && isLayerRef(free[0])) {
      const layer = findLayer(grouping, idOfRef(free[0]));
      if (layer && isKaleidoscope(layer)) return { kind: 'remove', layer };
      if (layer) return { kind: 'make', layer };
    }
    return free.length ? { kind: 'wrap', refs: free } : { kind: 'empty' };
  };
  const runKaleidoscope = action => {
    if (!action) return;
    const select = layerId => { openLayer(layerId); setLayerSel(new Set([layerId])); selectStrips?.([]); };
    if (action.kind === 'remove') update(current => removeKaleidoscope(current, grouping.id, action.layer.id));
    else if (action.kind === 'make') {
      update(current => setKaleidoscope(current, grouping.id, action.layer.id, { sides: 2 }));
      select(action.layer.id);
    } else {
      update(current => {
        const made = addKaleidoscope(current, grouping.id, action.kind === 'wrap' ? action.refs : [], {});
        if (made.layerId) select(made.layerId);
        return made.state;
      });
    }
  };
  const openKalMenu = (event, layerId) => {
    event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    setKalMenu({ layerId, x: box.left, y: box.bottom + 2 });
    setMenu('kal');
  };

  // ---- right-click menu
  const openContext = (event, ref) => {
    event.preventDefault();
    if (!topRefs(selectionRefs()).includes(ref)) { selectOnly(ref); anchorRef.current = ref; }
    setCtx({ x: event.clientX, y: event.clientY, ref, refs: actRefs(ref) });
    setMenu('ctx');
  };
  // A right-click menu with its own items, for rows that are not layers or strips.
  const openMenuAt = (event, items) => {
    event.preventDefault();
    event.stopPropagation();
    setCtx({ x: event.clientX, y: event.clientY, items });
    setMenu('ctx');
  };
  const overlayMenu = (event, overlay) => openMenuAt(event, [
    { id: 'options', label: 'Options...', run: () => openOverlayOptions(overlay.id) },
    { id: 'hide', label: overlay.hidden ? 'Show' : 'Hide', run: () => update(current => setOverlayHidden(current, grouping.id, overlay.id, !overlay.hidden)) },
    { id: 'delete', label: 'Delete', run: () => { if (selectedOverlay?.id === overlay.id) selectOverlay(null); update(current => removeOverlay(current, grouping.id, overlay.id)); } },
  ]);
  const compMenu = (event, item) => {
    openArrangement(item.id);
    openMenuAt(event, [
      { id: 'rename', label: 'Rename', run: () => setRenaming({ kind: 'grouping', id: item.id }) },
      { id: 'duplicate', label: 'Duplicate', run: () => duplicateArrangement() },
      { id: 'empty', label: 'New empty comp', run: () => emptyArrangement() },
      { id: 'delete', label: 'Delete', disabled: arrangementCount < 2, run: () => deleteArrangement(item) },
    ]);
  };
  const swatchMenu = (event, entry) => openMenuAt(event, [
    { id: 'edit', label: 'Edit...', run: () => setEditingSwatch(entry.id) },
    { id: 'duplicate', label: 'Make a copy', run: () => update(current => duplicateSwatch(current, entry.id).state || current) },
    { id: 'delete', label: 'Delete', disabled: !entry.custom, run: () => update(current => removeSwatch(current, entry.id)) },
  ]);
  const ctxItems = () => {
    if (ctx.items) return ctx.items;
    const { refs } = ctx;
    const layerRefs = refs.filter(isLayerRef);
    const unlocked = refs.filter(ref => !isLocked(ref));
    const lockedRow = isLocked(ctx.ref);
    const lockable = refs.filter(ref => !lockedAround(ref));
    const allLocked = lockable.length > 0 && lockable.every(ref => locks.has(ref));
    const releasable = unlocked.filter(ref => info.get(ref)?.parentId);
    const kalAction = kaleidoscopeActionFor(refs);
    return [
      { id: 'options', label: 'Options...', disabled: lockedRow, run: () => openOptions(ctx.ref) },
      { id: 'rename', label: 'Rename', disabled: lockedRow, run: () => startRename(ctx.ref) },
      { id: 'duplicate', label: 'Duplicate', disabled: !layerRefs.length, run: () => duplicateLayers(layerRefs) },
      { id: 'kaleidoscope', label: kalAction?.kind === 'remove' ? 'Remove Kaleidoscope' : 'Make Kaleidoscope', disabled: !kalAction, run: () => runKaleidoscope(kalAction) },
      { id: 'new-layer', label: 'Group', disabled: !unlocked.length, run: () => newLayer(unlocked) },
      { id: 'new-sublayer', label: 'New sublayer', disabled: !onlyOneLayer, run: () => newSublayer() },
      { id: 'release', label: 'Ungroup', disabled: !releasable.length, run: () => releaseRows(releasable) },
      { id: 'hide-others', label: 'Hide others', disabled: false, run: () => soloRows(refs) },
      { id: 'lock', label: allLocked ? 'Unlock' : 'Lock', disabled: !lockable.length, run: () => setRowsLocked(lockable, !allLocked) },
      { id: 'delete', label: 'Delete', disabled: !layerRefs.some(ref => !isLocked(ref)), run: () => deleteRows(refs) },
    ];
  };
  // The same arrow, Home, End and Tab behaviour as the arrangement menus.
  const menuKeyDown = event => {
    const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') { event.preventDefault(); items[(at + 1) % items.length]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
    else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); items[items.length - 1]?.focus(); }
    else if (event.key === 'Tab') setMenu(null);
  };

  // ---- keyboard, with focus on a row (never while typing in a field)
  const onRowKey = (event, ref) => {
    if (event.target !== event.currentTarget) return;
    const key = event.key;
    const mod = event.metaKey || event.ctrlKey;
    const layerId = isLayerRef(ref) ? idOfRef(ref) : null;
    const handled = () => event.preventDefault();
    if (key === 'F2') { handled(); startRename(ref); }
    else if (mod && key.toLowerCase() === 'g') {
      handled();
      if (event.shiftKey) releaseRows(actRefs(ref)); else newLayer(actRefs(ref));
    } else if (mod && key.toLowerCase() === 'a') {
      handled();
      applySelection(visibleRefs);
      if (!visibleRefs.includes(anchorRef.current)) anchorRef.current = ref;
    } else if (event.altKey && key === 'ArrowUp') { handled(); nudge(ref, -1); }
    else if (event.altKey && key === 'ArrowDown') { handled(); nudge(ref, 1); }
    else if (key === 'ArrowUp' || key === 'ArrowDown') { handled(); stepFocus(ref, key === 'ArrowUp' ? -1 : 1, event.shiftKey); }
    else if (key === 'ArrowRight' && layerId && closed.has(layerId)) { handled(); toggleOpen(layerId); }
    else if (key === 'ArrowLeft') {
      const parentId = info.get(ref)?.parentId;
      if (layerId && !closed.has(layerId)) { handled(); toggleOpen(layerId); }
      else if (parentId) { handled(); focusRow(layerRef(parentId)); }
    } else if (key === 'Delete' || key === 'Backspace') { handled(); deleteRows(actRefs(ref)); }
    else if (key === ' ') { handled(); pickRow(ref, event); }
    else if (key === 'Enter') { handled(); openOptions(ref); }
  };

  const rowProps = (ref, depth, name, selected, isHidden, expanded) => {
    const lifted = drag?.ids.includes(ref);
    const mark = dropAttr(ref);
    const markDepth = dropDepth(ref);
    const pointedAt = swatchDrag?.rowRef === ref;
    const alsoChanges = !pointedAt && swatchDrag?.also.includes(ref);
    const landing = landed[ref];
    const locked = isLocked(ref);
    return {
      className: `lyr-row${selected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${lifted ? ' is-lifted' : ''}${locked ? ' is-locked' : ''}`,
      onContextMenu: event => openContext(event, ref),
      role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': selected, 'aria-expanded': expanded,
      tabIndex: 0, 'data-layer-ref': ref, 'data-drop': mark,
      'data-pattern-drop': pointedAt ? 'true' : undefined,
      'data-pattern-drop-also': alsoChanges ? 'true' : undefined,
      'data-pattern-landed': landing?.phase,
      style: {
        '--depth': depth,
        ...(markDepth != null ? { '--drop-depth': markDepth } : {}),
        ...(pointedAt ? { '--ptn-drop': swatchDrag.gradient } : {}),
        ...(landing ? { '--landed': landing.gradient } : {}),
      },
      ...handlers('node', dragIdsFor(ref), name),
    };
  };

  // Double-click anywhere on a row but its name: Layer options for a layer, the Advanced fold for a strip.
  const openOptionsFromRow = (kind, id) => event => {
    if (event.target.closest?.('button, input, select, textarea, [data-no-drag]')) return;
    openOptions(kind === 'layer' ? layerRef(id) : stripRef(id));
  };
  const closeOptions = () => {
    setOptionsTarget(current => {
      if (current) focusAfterRef.current = current.kind === 'layer' ? layerRef(current.id) : stripRef(current.id);
      return null;
    });
  };

  // Layer options hands over to Swatch options: the first closes, so two modals never stack.
  const editSwatchFromOptions = swatchId => { setOptionsTarget(null); setEditingSwatch(swatchId); };
  const closeSwatchOptions = () => {
    setEditingSwatch(current => {
      if (current) focusSwatchAfter.current = current;
      return null;
    });
  };

  const rowTitle = name => `${name}. Double-click for options.`;
  const mirroredBy = useMemo(() => {
    const map = new Map();
    for (const row of rows) {
      if (row.type !== 'layer' || !row.layer.mirrorOf) continue;
      map.set(row.layer.mirrorOf, [...(map.get(row.layer.mirrorOf) || []), row.layer]);
    }
    return map;
  }, [rows]);

  // The layer a row really takes its pattern from when it sits in a mirror layer (at any
  // depth, or is one), following the links to the end. Null when no mirror is involved.
  // Inside a Kaleidoscope the pattern belongs to the group (the Kaleidoscope's direct child layer
  // holding the row), or to the Kaleidoscope itself for its direct strips. A group row is its own target.
  const kaleidoscopeHomeOf = ref => {
    const up = ancestorLayerIds(ref); // nearest first
    let at = -1;
    for (let i = up.length - 1; i >= 0; i -= 1) if (isKaleidoscope(findLayer(grouping, up[i]))) { at = i; break; }
    if (at < 0) return null;
    if (at === 0) return isLayerRef(ref) ? null : findLayer(grouping, up[0]);
    return findLayer(grouping, up[at - 1]);
  };
  const mirrorSourceOfRef = ref => {
    const home = kaleidoscopeHomeOf(ref);
    if (home) return home;
    const chainFor = from => (isLayerRef(from) ? [idOfRef(from), ...ancestorLayerIds(from)] : ancestorLayerIds(from));
    let source = null;
    let chain = chainFor(ref);
    for (let hop = 0; hop < 6; hop += 1) {
      const mirrorId = [...chain].reverse().find(id => findLayer(grouping, id)?.mirrorOf);
      const next = mirrorId ? findLayer(grouping, findLayer(grouping, mirrorId).mirrorOf) : null;
      if (!next || next.id === source?.id) break;
      source = next;
      chain = chainFor(layerRef(next.id));
    }
    return source;
  };
  // Where a pattern dropped on this row really goes: a layer or a strip.
  const effectiveTargetOf = ref => {
    if (!info.get(ref)) return null;
    const source = mirrorSourceOfRef(ref);
    if (source) return { kind: 'layer', id: source.id };
    return isLayerRef(ref) ? { kind: 'layer', id: idOfRef(ref) } : { kind: 'strip', id: idOfRef(ref) };
  };
  // The rows that show the result: the target, and every layer mirroring it.
  const landingRefsOf = effective => (effective.kind === 'layer'
    ? [layerRef(effective.id), ...(mirroredBy.get(effective.id) || []).map(copy => layerRef(copy.id))]
    : [stripRef(effective.id)]);
  const patternNowOn = effective => {
    if (effective.kind === 'layer') {
      const layer = findLayer(grouping, effective.id);
      return layer && playsOwnLook(layer) ? layer.look.swatchId : null;
    }
    return stripLookOf(grouping, effective.id)?.swatchId ?? null;
  };

  // A swatch is drawn with its base pattern's gradient.
  const gradientOfSwatch = swatchId => { const swatch = swatchOf(groupings, swatchId); return patternGradient(REAL_PATTERN_BY_ID.get(swatch?.patternId), swatch); };

  // Plays the landing animation on these rows. A second landing on the same row
  // swaps the animation name (a / b), so it restarts even inside the first one.
  const land = (refs, swatchId, gradientOverride) => {
    const gradient = gradientOverride || gradientOfSwatch(swatchId);
    if (!gradient) return;
    setLanded(current => {
      const next = { ...current };
      for (const ref of refs) next[ref] = { phase: current[ref]?.phase === 'a' ? 'b' : 'a', gradient };
      return next;
    });
    for (const ref of refs) {
      window.clearTimeout(landTimers.current.get(ref));
      landTimers.current.set(ref, window.setTimeout(() => {
        landTimers.current.delete(ref);
        setLanded(current => {
          if (!(ref in current)) return current;
          const { [ref]: _done, ...rest } = current;
          return rest;
        });
      }, LANDED_MS));
    }
  };

  // Every strip a pattern applied to this target shows on: the strip itself, or the
  // layer's strips and those of every layer mirroring it.
  const stripIdsOfEffective = effective => {
    if (effective.kind !== 'layer') return [effective.id];
    const ids = new Set();
    for (const layerId of [effective.id, ...(mirroredBy.get(effective.id) || []).map(copy => copy.id)]) {
      const layer = findLayer(grouping, layerId);
      if (layer) for (const id of stripIdsIn(layer)) ids.add(id);
    }
    return [...ids];
  };
  // After a pattern is applied: the run along its strips on the canvas, and the
  // light preview switched on and playing so the owner sees it move on the artwork.
  const landOnCanvas = (effective, swatchId) => {
    const gradient = gradientOfSwatch(swatchId) || '';
    landToken.current += 1;
    onPatternLanded?.({ stripIds: stripIdsOfEffective(effective), gradient, token: landToken.current });
    if (previewPlaying) return;
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // The toggle turns the light on and plays it. Reduced motion gets the light, and Play stays the owner's.
    if (reduced) enableLightPreview?.(); else togglePreviewPlaying?.();
  };

  // The swatch click path: the Pattern panel has applied it to the target it shows.
  const patternClicked = swatchId => {
    const effective = patternTarget.kind === 'layer'
      ? { kind: 'layer', id: patternTarget.layer.id }
      : patternTarget.kind === 'none' ? null
        : patternTarget.mirrorSource ? { kind: 'layer', id: patternTarget.mirrorSource.id } : { kind: 'strip', id: patternTarget.stripId };
    pushRecent(swatchId);
    if (effective && patternNowOn(effective) !== swatchId) land(landingRefsOf(effective), swatchId);
    if (effective) landOnCanvas(effective, swatchId);
  };

  // A swatch dropped on a row: its id goes to the effective target as the look (a
  // custom swatch plays its variant), and the effect is switched on.
  const dropPattern = (effective, swatchId) => {
    if (isLocked(effective.kind === 'layer' ? layerRef(effective.id) : stripRef(effective.id))) return;
    const was = patternNowOn(effective);
    update(current => {
      const group = current.groupings.find(item => item.id === grouping.id);
      if (!group) return current;
      if (effective.kind === 'layer') {
        const layer = findLayer(group, effective.id);
        if (!layer) return current;
        return setLayerLookOn(setLayerLook(current, group.id, layer.id, swatchId), group.id, layer.id, true);
      }
      return setStripLook(current, group.id, effective.id, swatchId);
    });
    pushRecent(swatchId);
    if (was !== swatchId) land(landingRefsOf(effective), swatchId);
    landOnCanvas(effective, swatchId);
    if (effective.kind === 'layer') selectLayer(effective.id, false); else selectStripRow(effective.id, false);
  };

  // The strip under the pointer when it is on the canvas: the strip's wide hit path,
  // its name callout, or one of its LED dots (their test id carries the strip id).
  const canvasStripIdAt = element => {
    const fromPath = element.closest('[data-strip-path]')?.dataset.stripPath || element.closest('[data-strip-callout]')?.dataset.stripCallout;
    if (fromPath && stripById.has(fromPath)) return fromPath;
    const led = element.closest('[data-testid^="strip-led-"]')?.dataset.testid;
    const fromLed = led ? led.slice('strip-led-'.length).replace(/-\d+$/, '') : null;
    return fromLed && stripById.has(fromLed) ? fromLed : null;
  };
  // What is under the pointer: a row in the panel, or a strip on the canvas. A canvas
  // strip counts exactly as its row would.
  const resolveSwatchRow = (x, y) => {
    const element = document.elementFromPoint(x, y);
    if (!element) return null;
    let ref = null;
    if (panelRef.current?.contains(element)) {
      ref = element.closest('[data-layer-ref]')?.dataset.layerRef ?? null;
    } else {
      const stripId = canvasStripIdAt(element);
      ref = stripId ? stripRef(stripId) : null;
    }
    const effective = ref ? effectiveTargetOf(ref) : null;
    if (!effective) return null;
    // A locked layer or strip does not take a pattern.
    if (isLocked(effective.kind === 'layer' ? layerRef(effective.id) : stripRef(effective.id))) return null;
    const also = effective.kind === 'layer' ? landingRefsOf(effective).filter(other => other !== ref) : [];
    return { rowRef: ref, effective, also, stripIds: stripIdsOfEffective(effective) };
  };
  // The placed look: a movable frame over the artwork, not a layer's look. A
  // swatch click or drop turns it on, fitted to the strips it was aimed at.
  const placedFitIds = () => {
    if (liveLayerSel.length) return [...new Set(liveLayerSel.flatMap(id => stripIdsIn(findLayer(grouping, id))))];
    return [...selectedIds].filter(id => stripById.has(id));
  };
  // With an overlay selected a swatch changes its picture; otherwise (and
  // always for a drop, `fresh`) it adds a new overlay on top.
  const addPicture = (picture, palette = '', targets = [], extra = {}) => {
    let made = null;
    update(current => {
      const result = addOverlay(current, grouping.id, { ...extra, picture, targets }, { palette });
      made = result.overlayId;
      return result.state;
    });
    if (made) selectOverlay(grouping.id, made);
    else showLedError('An arrangement holds up to 4 overlays. Remove one first.');
    return made;
  };
  // A new overlay plays on what it was dropped on, or on the selected rows
  // (select two layers, click a swatch); with nothing selected, everywhere.
  const placePlaced = (swatch, { ids = null, refit = false, fresh = false, targets = null } = {}) => {
    const fit = placedFitStrips({ strips, hidden, targetIds: ids ?? placedFitIds() });
    // The look designer and a placed look both colour the LEDs: the later one wins.
    if (getLookDesigner().look) setLookDesigner(null);
    const current = fresh ? null : selectedOverlay;
    // A saved preset (lib/overlayPresets.js): a new overlay with its options,
    // or, with one selected, those options on it (its frame stays).
    if (swatch.preset) {
      const patch = presetAsPatch(swatch.preset);
      if (!current) {
        const picture = normalizePlacedLook(patch.picture, { strips: fit });
        addPicture(picture, '', targets ?? topRefs(selectionRefs()),
          { name: swatch.preset.name, amount: patch.amount, blend: patch.blend, effects: swatch.preset.effects ? normalizeOverlayEffects({ ...swatch.preset.effects, slow: 1 }) : undefined });
        return;
      }
      update(state => updateOverlay(state, grouping.id, current.id, overlayPresetPatch(current, patch)));
      return;
    }
    const picture = placedLookFromSwatch(current?.picture || null, swatch, fit, { refit });
    if (!current) { addPicture(picture, swatch.palette, targets ?? topRefs(selectionRefs())); return; }
    const named = current.name === overlayDefaultName(current.picture) || /^(Ember|Tide|Moss) (sweep|rings)$/.test(current.name);
    update(state => updateOverlay(state, grouping.id, current.id, { picture, ...(named ? { name: overlayDefaultName(picture, swatch.palette) } : {}) }));
  };
  const removeSelectedOverlay = () => {
    if (!selectedOverlay) return;
    selectOverlay(null);
    update(current => removeOverlay(current, grouping.id, selectedOverlay.id));
  };
  const placedToggled = swatch => {
    if (isPlacedSwatchOn(placedLook, swatch)) removeSelectedOverlay();
    else placePlaced(swatch);
  };
  // A placed look opened from somewhere else (a recording in Pattern Lab)
  // becomes an overlay of the open arrangement, so there is one way to place
  // a look. The older inspector (a build switch) keeps its own try-out.
  const tryOut = usePlacedLookPreview();
  const tryOutSavedAs = usePlacedLookSavedAs();
  const legacyInspector = useMemo(() => legacyInspectorDefault(import.meta.env), []);
  useEffect(() => {
    if (!tryOut || legacyInspector) return;
    const savedAs = tryOutSavedAs;
    setPlacedLookPreview(null);
    if (addPicture(tryOut)) setPlacedLookSavedAs(savedAs);
  }, [tryOut]); // eslint-disable-line react-hooks/exhaustive-deps
  // A double-click is two clicks first, which leave it off: turn it on, then open its options.
  const placedEdited = swatch => {
    if (!isPlacedSwatchOn(placedLook, swatch)) placePlaced(swatch);
    focusPlacedAfter.current = swatch.id;
    setEditingPlaced(true);
  };
  const openPlacedOptions = () => { focusPlacedAfter.current = 'edit'; setEditingPlaced(true); };
  // A double-click on an overlay row: Escape or Done hands focus back to that row.
  const openOverlayOptions = overlayId => { focusPlacedAfter.current = `row:${overlayId}`; setEditingPlaced(true); };
  const closePlacedOptions = () => setEditingPlaced(false);
  const openSymmetryOptions = () => { focusSymmetryAfter.current = true; setEditingSymmetry(true); };
  const closeSymmetryOptions = () => setEditingSymmetry(false);
  // "Choose sides myself" on the canvas asks for this box to open (a count, so each ask counts once).
  const seenSymmetryRequest = useRef(symmetryRequest);
  useEffect(() => {
    if (seenSymmetryRequest.current === symmetryRequest) return;
    seenSymmetryRequest.current = symmetryRequest;
    openSymmetryOptions();
  }); // eslint-disable-line react-hooks/exhaustive-deps
  const dropPlaced = (hit, swatch) => {
    placePlaced(swatch, { ids: stripIdsOfRef(hit.rowRef), refit: true, fresh: true, targets: [hit.rowRef] });
    land(landingRefsOf(hit.effective), null, swatch.gradient);
    if (hit.effective.kind === 'layer') selectLayer(hit.effective.id, false); else selectStripRow(hit.effective.id, false);
  };
  const endSwatchDrag = (event, cancelled) => {
    const current = swatchPending.current;
    if (!current || current.pointerId !== event.pointerId) return;
    swatchPending.current = null;
    current.hold?.stop();
    if (!current.active) return;
    swatchSuppressClick.current = true;
    window.setTimeout(() => { swatchSuppressClick.current = false; }, current.hold ? 120 : 0);
    setSwatchDrag(null);
    if (cancelled || current.cancelled) return;
    // On the bin: an overlay row is deleted, and so is a swatch of your own.
    if (document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-layer-trash]')) {
      if (current.overlayId) {
        if (selectedOverlay?.id === current.overlayId) selectOverlay(null);
        update(state => removeOverlay(state, grouping.id, current.overlayId));
      } else if (!current.placed && swatchOf(groupings, current.swatchId)?.custom) {
        update(state => removeSwatch(state, current.swatchId));
      }
      return;
    }
    const hit = resolveSwatchRow(event.clientX, event.clientY);
    // An overlay row dropped on a row plays there (Alt or Option adds it); on the pinned group, everywhere.
    if (current.overlayId) {
      const change = overlayDropChange({ groupingId: grouping.id, overlayId: current.overlayId, rowRef: hit?.rowRef, element: document.elementFromPoint(event.clientX, event.clientY), add: event.altKey });
      if (change) update(change);
      return;
    }
    // A picture swatch dropped on the artwork away from any strip plays on everything.
    if (!hit && current.placed && !panelRef.current?.contains(document.elementFromPoint(event.clientX, event.clientY))
      && document.elementFromPoint(event.clientX, event.clientY)?.closest('svg')) { placePlaced(current.placed, { fresh: true, targets: [] }); return; }
    if (!hit) return;
    if (current.placed) dropPlaced(hit, current.placed);
    else dropPattern(hit.effective, current.swatchId);
  };
  // One lift for a pattern swatch and a placed swatch alike: `item` is
  // { swatchId, label, placed }, where `placed` is the placed swatch or null.
  const liftHandlers = item => {
    const gradientOf = () => (item.placed ? item.placed.gradient : gradientOfSwatch(item.swatchId));
    // An overlay row lifts like a placed swatch (item.overlayId names it).
    const lifted = (x, y, hit) => ({
      swatchId: item.swatchId, label: item.label, gradient: gradientOf(), placed: item.placed,
      x, y, rowRef: hit?.rowRef ?? null, effective: hit?.effective ?? null, also: hit?.also ?? [], stripIds: hit?.stripIds ?? [],
    });
    return {
      onPointerDown: event => {
        if (event.button !== 0) return;
        swatchPending.current?.hold?.stop();
        const pending = { swatchId: item.swatchId, label: item.label, placed: item.placed, overlayId: item.overlayId || null, startX: event.clientX, startY: event.clientY, active: false, cancelled: false, pointerId: event.pointerId, element: event.currentTarget, hold: null };
        swatchPending.current = pending;
        // A mouse or pen keeps the pointer from the press on: a swatch is
        // small, and a quick drag leaves it before it has moved far enough
        // to count as a lift, so the moves that would lift it went elsewhere.
        // (An overlay row is wide, and its name and picture take their own
        // double-clicks, so it is not held.)
        if (event.pointerType !== 'touch' && !item.overlayId) {
          try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
        }
        // A finger lifts the swatch where it was held, once the hold completes.
        pending.hold = startTouchHold(event, () => {
          if (swatchPending.current !== pending || pending.cancelled) return;
          pending.active = true;
          try { pending.element.setPointerCapture(pending.pointerId); } catch { /* Pointer already gone. */ }
          setSwatchDrag(lifted(pending.startX, pending.startY, resolveSwatchRow(pending.startX, pending.startY)));
        });
      },
      onPointerMove: event => {
        const current = swatchPending.current;
        if (!current || current.pointerId !== event.pointerId || current.cancelled) return;
        if (current.hold) {
          const held = current.hold.track(event.clientX, event.clientY);
          if (held === 'abandoned') { swatchPending.current = null; return; }
          if (held === 'pending') return;
        }
        if (!current.active) {
          if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < SWATCH_DRAG_PX) return;
          current.active = true;
          try { current.element.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
        }
        setSwatchDrag(lifted(event.clientX, event.clientY, resolveSwatchRow(event.clientX, event.clientY)));
      },
      onPointerUp: event => endSwatchDrag(event, false),
      onPointerCancel: event => endSwatchDrag(event, true),
    };
  };
  const swatchHandlers = (swatchId, label) => liftHandlers({ swatchId, label, placed: null });
  const placedHandlers = swatch => liftHandlers({ swatchId: swatch.dragId, label: swatch.label, placed: swatch });
  const overlayHandlers = overlay => liftHandlers(overlayLiftItem(overlay));
  const overlayChoices = useMemo(() => overlayTargetChoices(grouping, strips), [grouping, strips]);
  const overlayNames = useMemo(() => new Map(overlayChoices.map(choice => [choice.ref, choice.name])), [overlayChoices]);
  const overlayRowProps = overlay => ({ update, selected: overlay.id === selectedOverlay?.id, onOpen: openOverlayOptions, onContext: overlayMenu,
    onSelect: clearSelection, dragHandlers: overlayHandlers(overlay), names: overlayNames });
  const overlayRowsOf = (ref, depth) => overlayRowsUnder(grouping, ref).map(overlay => (
    <OverlayRow key={overlay.id} overlay={overlay} grouping={grouping} onRef={ref} depth={depth} {...overlayRowProps(overlay)}/>
  ));

  // What each row is actually playing, and where that comes from: its own
  // pattern, the layer above that plays it, or the layer it mirrors.
  const effects = useMemo(() => {
    const map = new Map();
    const sectionPattern = stripId => (sectionTargets || []).find(item => item.kind === 'section' && item.stripId === stripId)?.look?.patternId || '';
    const mirrors = [];
    // A Kaleidoscope's groups play as it says: the group's pattern, else the
    // Kaleidoscope's, else the one around it. Strips' own patterns do not count inside.
    const fillKaleidoscope = (node, effect) => {
      if (node.stripId) { map.set(stripRef(node.stripId), effect); return; }
      map.set(layerRef(node.id), effect);
      node.children.forEach(child => fillKaleidoscope(child, effect));
    };
    const walkKaleidoscope = (layer, inherited) => {
      let own = inherited;
      if (playsOwnLook(layer)) own = { patternId: layer.look.patternId, look: layer.look, from: layer.name, ownerId: layer.id };
      else if (!inherited) {
        const first = stripIdsIn(layer)[0];
        own = first ? { patternId: sectionPattern(first), from: layer.name, ownerId: layer.id } : null;
      }
      map.set(layerRef(layer.id), own ? { ...own, own: own.ownerId === layer.id } : null);
      for (const node of layer.children) {
        if (node.stripId || !playsOwnLook(node)) fillKaleidoscope(node, own ? { ...own, own: false } : null);
        else {
          const group = { patternId: node.look.patternId, look: node.look, from: node.name, ownerId: node.id };
          map.set(layerRef(node.id), { ...group, own: true });
          node.children.forEach(child => fillKaleidoscope(child, { ...group, own: false }));
        }
      }
    };
    const walk = (layer, inherited) => {
      if (isKaleidoscope(layer)) { walkKaleidoscope(layer, inherited); return; }
      let own = inherited;
      if (layer.mirrorOf) { own = null; mirrors.push(layer); }
      else if (playsOwnLook(layer)) own = { patternId: layer.look.patternId, look: layer.look, from: layer.name, ownerId: layer.id };
      else if (!inherited) {
        // A top layer with no pattern of its own plays what its first strip already had.
        const first = stripIdsIn(layer)[0];
        own = first ? { patternId: sectionPattern(first), from: layer.name, ownerId: layer.id } : null;
      }
      map.set(layerRef(layer.id), own ? { ...own, own: own.ownerId === layer.id } : null);
      for (const node of layer.children) {
        if (node.stripId) {
          // A strip with a pattern of its own plays it itself, whatever its layer plays.
          const strip = stripLookOf(resolved, node.stripId);
          map.set(stripRef(node.stripId), strip ? { patternId: strip.patternId, look: strip, from: '', own: true } : own ? { ...own, own: false } : null);
        } else walk(node, own);
      }
    };
    resolved.layers.forEach(layer => walk(layer, null));
    for (const layer of mirrors) {
      const source = findLayer(resolved, layer.mirrorOf);
      const shown = source ? map.get(layerRef(source.id)) : null;
      const effect = shown ? { patternId: shown.patternId, look: shown.look, from: source.name, own: false, mirror: true } : null;
      const fill = node => {
        if (node.stripId) map.set(stripRef(node.stripId), effect);
        else { map.set(layerRef(node.id), effect); node.children.forEach(fill); }
      };
      fill(layer);
    }
    for (const strip of strips) {
      if (map.has(stripRef(strip.id))) continue;
      const own = stripLookOf(resolved, strip.id);
      map.set(stripRef(strip.id), { patternId: own ? own.patternId : sectionPattern(strip.id), look: own, from: '', own: true });
    }
    return map;
  }, [resolved, strips, sectionTargets]);

  // The pixel amount, then the swatch of the pattern playing there as the last thing in the row.
  const pixelCell = (id, count, selected, ref) => {
    const effect = effects.get(ref);
    const pattern = effect?.patternId ? REAL_PATTERN_BY_ID.get(effect.patternId) : null;
    const label = pattern ? `Plays ${pattern.label}${effect.mirror ? `, mirroring ${effect.from}` : effect.own || !effect.from ? '' : `, from ${effect.from}`}` : 'No pattern yet';
    return <>
      <span className={`lyr-pixels${selected ? ' is-selected' : ''}`} data-testid={`layer-pixels-${id}`}>{count}</span>
      <span className={`lyr-fx${pattern ? '' : ' is-empty'}${effect?.own ? ' is-own' : ''}`} title={label}
            data-testid={`layer-effect-${id}`} data-pattern={pattern ? effect.patternId : undefined}
            style={pattern ? { background: patternGradient(pattern, effect.look) } : undefined}/>
      <span className={`lyr-target${selected ? ' is-on' : ''}`} data-testid={`layer-target-${id}`} title="Select" aria-hidden="true"
            onClick={event => { event.stopPropagation(); if (suppressClickRef.current) return; selectOnly(ref); anchorRef.current = ref; }}><i/></span>
    </>;
  };

  const stripRow = (strip, depth) => {
    const ref = stripRef(strip.id);
    const selected = stripIsSelected(strip.id);
    const isHidden = Boolean(hidden?.[strip.id]);
    const flip = actions().flipInfo?.(strip.id) || { flipped: false, reason: '' };
    const pin = pinOf.get(strip.id);
    const isRenaming = renaming?.kind === 'strip' && renaming.id === strip.id;
    // Only worth marking when there are artwork lines to put the strip on.
    const offArtwork = isCardPlaceholderStrip(strip) && hasArtworkPaths(vectorLayers);
    const props = rowProps(ref, depth, strip.name, selected, isHidden);
    return (
      <div key={ref} {...props} className={`${props.className}${offArtwork ? ' is-unplaced' : ''}`}
           title={rowTitle(strip.name)}
           data-testid={`layer-strip-${strip.id}`} aria-keyshortcuts="F2 Enter Alt+ArrowUp Alt+ArrowDown"
           onClick={event => pickRow(ref, event)} onDoubleClick={openOptionsFromRow('strip', strip.id)}
           onKeyDown={event => onRowKey(event, ref)}>
        <span className="lyr-colorbar" style={{ background: tints.stripTints.get(strip.id) }} aria-hidden="true"/>
        {eyeButton(ref, strip.id, strip.name, isHidden, 'Show this strip', 'Hide this strip')}
        {lockButton(ref, strip.id, strip.name)}
        {pin == null
          ? <span className="lyr-tab is-mix" title="Not on an output yet" aria-hidden="true">-</span>
          : <button type="button" className="lyr-tab lyr-pin" data-no-drag tabIndex={-1} data-testid={`layer-pin-${strip.id}`}
                    style={{ background: schematicStripColor(strip, gpioColors) }} aria-label={`${pinName(pin)}. Show ${strip.name} in Wiring`}
                    title={`${pinName(pin)}. Click to see it in Wiring.`}
                    onClick={event => { event.stopPropagation(); showInWiring(strip.id); }}>{pin}</button>}
        <span className="lyr-indent" aria-hidden="true"/>
        <span className="lyr-arrow-gap" aria-hidden="true"/>
        {offArtwork && <span className="lyr-unplaced-dot" data-testid={`layer-unplaced-${strip.id}`} title="Not on the artwork yet" role="img" aria-label="Not on the artwork yet"/>}
        {!offArtwork && strip.traceCheck && <span className="lyr-unplaced-dot is-check" data-testid={`layer-check-${strip.id}`} title="Placed by size. Check this strip is on the right line." role="img" aria-label="Check this strip is on the right line"/>}
        {isRenaming
          ? <NameField value={strip.name} label={`New name for ${strip.name}`}
                       onCommit={name => renameStrip(strip.id, name)} onDone={() => setRenaming(null)}/>
          : <span className="lyr-name"
                  onDoubleClick={event => { event.stopPropagation(); startRename(ref); }}>{strip.name}</span>}
        {flip.flipped && <span className="lyr-mark" title="Reversed: fed from the far end">{Icon.flip}</span>}
        {pixelCell(strip.id, strip.pixelCount, selected, stripRef(strip.id))}
      </div>
    );
  };

  const layerRow = (row, depth) => {
    const { layer } = row;
    const ref = layerRef(layer.id);
    const selected = liveLayerSel.includes(layer.id);
    const open = !closed.has(layer.id);
    const ids = stripIdsIn(layer);
    const allHidden = ids.length > 0 && ids.every(id => hidden?.[id]);
    const pins = new Set(ids.map(id => pinOf.get(id)));
    const firstStrip = stripById.get(ids[0]);
    const onePin = ids.length > 0 && pins.size === 1 && pinOf.has(ids[0]) && firstStrip;
    const pixels = ids.reduce((sum, id) => sum + (Number(stripById.get(id)?.pixelCount) || 0), 0);
    const source = layer.mirrorOf ? findLayer(grouping, layer.mirrorOf) : null;
    // Both ends of a mirror link are marked, and selecting one lights up the other.
    const copies = mirroredBy.get(layer.id) || [];
    const partnerSelected = (source && liveLayerSel.includes(source.id)) || copies.some(copy => liveLayerSel.includes(copy.id));
    const isRenaming = renaming?.kind === 'layer' && renaming.id === layer.id;
    const kal = isKaleidoscope(layer) ? { sides: kaleidoscopeSidesOf(layer) } : null;
    const owner = row.parentId ? findLayer(grouping, row.parentId) : null;
    const groupOf = owner && isKaleidoscope(owner) ? kaleidoscopeSidesOf(owner) : null;
    return (
      <div key={ref} className="lyr-node">
        <div {...rowProps(ref, depth, layer.name, selected, allHidden, open)}
             data-mirror-link={source ? 'copy' : copies.length ? 'source' : undefined}
             data-mirror-partner={partnerSelected || undefined}
             title={rowTitle(layer.name)}
             data-testid={`layer-row-${layer.id}`} aria-keyshortcuts="F2 Enter Delete Alt+ArrowUp Alt+ArrowDown"
             onClick={event => pickRow(ref, event)} onDoubleClick={openOptionsFromRow('layer', layer.id)}
             onKeyDown={event => onRowKey(event, ref)}>
          <span className="lyr-colorbar" style={{ background: tints.layerTints.get(layer.id) }} aria-hidden="true"/>
          {eyeButton(ref, layer.id, layer.name, allHidden, 'Show everything in this layer', 'Hide everything in this layer')}
          {lockButton(ref, layer.id, layer.name)}
          {!ids.length
            ? <span className="lyr-tab is-empty" title="No strips yet" aria-hidden="true"/>
            : onePin
              ? <span className="lyr-tab" style={{ background: schematicStripColor(firstStrip, gpioColors) }} title={`GPIO ${pinOf.get(ids[0])}`} aria-hidden="true">{pinOf.get(ids[0])}</span>
              : <span className="lyr-tab is-mix" title="Strips on several GPIOs" aria-hidden="true">mix</span>}
          <span className="lyr-indent" aria-hidden="true"/>
          <button type="button" className="lyr-arrow" data-no-drag data-testid={`layer-arrow-${layer.id}`} tabIndex={-1}
                  aria-label={`${open ? 'Close' : 'Open'} ${layer.name}`} title={open ? 'Close this layer' : 'Open this layer'}
                  onClick={event => { event.stopPropagation(); toggleOpen(layer.id); }}>{Icon.chevron}</button>
          {isRenaming
            ? <NameField value={layer.name} label={`New name for ${layer.name}`}
                         onCommit={name => update(current => renameLayer(current, grouping.id, layer.id, name))} onDone={() => setRenaming(null)}/>
            : <span className="lyr-name lyr-layer-name"
                    onDoubleClick={event => { event.stopPropagation(); startRename(ref); }}>{layer.name}</span>}
          {kal && <button type="button" className="lyr-kaltag" data-no-drag data-testid={`layer-kaleidoscope-${layer.id}`}
                          aria-haspopup="menu" aria-expanded={menu === 'kal' && kalMenu?.layerId === layer.id}
                          title="Kaleidoscope: each group inside plays as one strip, cut into N equal parts. Part 1 plays the pattern, the others reflect it."
                          onClick={event => openKalMenu(event, layer.id)}>{Icon.kaleidoscope}<span>{kal.sides === 2 ? 'Mirror' : `${kal.sides} sides`}</span></button>}
          {groupOf && <span className="lyr-kalgroup" data-testid={`layer-kal-group-${layer.id}`} title="Plays as one strip, cut into N parts">{`÷${groupOf}`}</span>}
          {/* Marks, not buttons: a click in the middle of a row must select that row. */}
          {source && <span className="lyr-mark lyr-mark-mirror" data-testid={`layer-mirror-mark-${layer.id}`}
                           data-flip={layer.mirrorFlip ? 'true' : undefined}
                           title={`Mirrors ${source.name}${layer.mirrorFlip ? ', reversed' : ''}. To unlink, select this layer and press Mirror.`}>{Icon.mirror}<span>{source.name}</span></span>}
          {copies.length > 0 && <span className="lyr-mark lyr-mark-mirror is-source" data-testid={`layer-mirrored-by-${layer.id}`}
                           title={`Mirrored by ${copies.map(copy => copy.name).join(', ')}`}>{Icon.mirror}<span>{copies.map(copy => copy.name).join(', ')}</span></span>}
          {pixelCell(layer.id, pixels, selected, layerRef(layer.id))}
        </div>
      </div>
    );
  };

  // Reading the direction of an existing mirror link is still needed when its source is changed in
  // Layer options, so this stays. Read from the state being changed, so it is one undo step with the link.
  const mirrorFlipIn = (state, copyId, sourceId) => {
    const open = activeGrouping(state);
    const copy = findLayer(open, copyId);
    const source = findLayer(open, sourceId);
    if (!copy || !source) return false;
    const line = layer => stripIdsIn(layer).flatMap(id => stripById.get(id)?.pixels || []);
    return mirrorNeedsFlip(line(source), line(copy));
  };
  const footKalAction = kaleidoscopeActionFor(selectionRefs());
  const hasLayers = grouping.layers.length > 0;
  const onlyOneLayer = liveLayerSel.length === 1;
  const totalLeds = (state.strips || []).reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
  const kalLabel = footKalAction?.kind === 'remove' ? 'Remove Kaleidoscope' : 'Kaleidoscope';
  const kalTitle = footKalAction?.kind === 'remove' ? 'Remove Kaleidoscope: the layer and its strips stay.'
    : footKalAction?.kind === 'make' ? 'Make this layer a Kaleidoscope: its strips play as one strip, cut into equal parts.'
    : footKalAction?.kind === 'wrap' ? 'Kaleidoscope: put the selection in one. Each layer becomes a group, cut into equal parts.'
    : 'Kaleidoscope: add one. Put layers inside it. Each plays as one strip, cut into equal parts.';
  const layerCount = rows.filter(row => row.type === 'layer').length;

  // What the Pattern panel edits: one selected layer, or else one selected strip.
  // A strip inside a mirror layer cannot hold a pattern: it carries the layer it shows instead.
  const loneStripIds = [...selectedIds].filter(id => stripById.has(id) && stripIsSelected(id));
  let patternTarget = { kind: 'none' };
  if (liveLayerSel.length === 1 && loneStripIds.length === 0) {
    const layer = findLayer(resolved, liveLayerSel[0]);
    if (layer) {
      const parentId = info.get(layerRef(layer.id))?.parentId;
      patternTarget = { kind: 'layer', layer, path: layerPath(layer.id), parentName: parentId ? findLayer(grouping, parentId)?.name || '' : '' };
    }
  } else if (liveLayerSel.length === 0 && loneStripIds.length === 1) {
    const strip = stripById.get(loneStripIds[0]);
    const node = info.get(stripRef(strip.id));
    const owner = node && !node.unsorted && node.parentId ? findLayer(grouping, node.parentId) : null;
    const mirrorSource = mirrorSourceOfRef(stripRef(strip.id));
    const look = stripLookOf(resolved, strip.id);
    patternTarget = owner
      ? { kind: 'strip-in-layer', stripId: strip.id, stripName: strip.name, layerId: owner.id, layerName: owner.name, look, mirrorSource }
      : { kind: 'loose-strip', stripId: strip.id, stripName: strip.name, look, mirrorSource: null };
  }
  // A locked layer or strip does not take a pattern: the Pattern panel then has nothing to edit.
  const patternTargetRef = patternTarget.kind === 'layer' ? layerRef(patternTarget.layer.id)
    : patternTarget.kind === 'none' ? null
      : patternTarget.mirrorSource ? layerRef(patternTarget.mirrorSource.id) : stripRef(patternTarget.stripId);
  if (patternTargetRef && isLocked(patternTargetRef)) patternTarget = { kind: 'none' };
  const selectNewLayer = layerId => { setLayerSel(new Set([layerId])); selectStrips?.([]); };
  const duplicateSelected = () => {
    if (liveLayerSel.length !== 1) return;
    update(current => {
      const made = duplicateLayer(current, grouping.id, liveLayerSel[0], { mirror: false });
      if (made.layerId) selectNewLayer(made.layerId);
      return made.state;
    });
  };

  // A new arrangement starts as a copy of the open one and takes the next number as its name.
  // A double-click on the tab renames it.
  function duplicateArrangement() {
    setMenu(null);
    if (mode !== 'arrange') onMode?.('arrange');
    update(current => addGrouping(current, nextCompNumber(current.groupings)));
  }

  // An Empty comp holds no layers and is never filled: every strip plays on
  // its own, as wired, which is what lies underneath any comp.
  function emptyArrangement() {
    setMenu(null);
    if (mode !== 'arrange') onMode?.('arrange');
    update(current => {
      const taken = new Set(current.groupings.map(item => item.name));
      let name = 'Empty';
      for (let n = 2; taken.has(name); n += 1) name = `Empty ${n}`;
      return addEmptyGrouping(current, name);
    });
  }

  // A new arrangement with one layer per GPIO pin, as one undo step. It is named By GPIO, then By GPIO 2, 3...
  function arrangementFromPins() {
    setMenu(null);
    const buckets = pinBuckets();
    update(current => {
      const taken = new Set(current.groupings.map(item => item.name));
      let name = 'By GPIO';
      for (let n = 2; taken.has(name); n += 1) name = `By GPIO ${n}`;
      const blank = addBlankGrouping(current, name);
      return seedGrouping(blank, blank.activeId, buckets);
    });
  }

  // Grouping works as it does in Illustrator, wherever the selection was made:
  // Cmd+G turns the selected strips into a layer (a sublayer when they sit
  // inside one), Cmd+Shift+G ungroups them, and a right-click on a strip in
  // the artwork opens the same menu its row has. A focused row handles its own
  // keys first; fields and open dialogs are left alone.
  const groupingNow = useRef(null);
  groupingNow.current = { mode, newLayer, releaseRows, selectionRefs, openContext, clearLayerSel: () => setLayerSel(current => (current.size ? new Set() : current)), lineCount: state.pathSel?.length || 0, groupLines: state.createLayerGroup };
  useEffect(() => {
    const busy = target => Boolean(target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
      || Boolean(document.querySelector('[role="dialog"]'));
    const onKey = event => {
      const now = groupingNow.current;
      if (event.defaultPrevented || now.mode === 'wiring' || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key.toLowerCase() !== 'g' || busy(event.target)) return;
      const refs = now.selectionRefs();
      if (event.shiftKey) { if (!refs.length) return; event.preventDefault(); now.releaseRows(refs); return; }
      if (refs.length) { event.preventDefault(); now.newLayer(refs); }
      else if (now.lineCount >= 2) { event.preventDefault(); now.groupLines?.(); }
    };
    const onContext = event => {
      const now = groupingNow.current;
      const stripId = event.target?.closest?.('[data-strip-hit]')?.getAttribute('data-strip-hit');
      if (!stripId || now.mode === 'wiring' || event.defaultPrevented) return;
      now.openContext(event, stripRef(stripId));
    };
    // Picking a strip on the artwork is a new selection: layers picked in the
    // list before it are no longer part of it.
    const onPick = event => {
      if (event.target?.closest?.('[data-strip-hit]')) groupingNow.current.clearLayerSel();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('contextmenu', onContext);
    window.addEventListener('click', onPick, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('contextmenu', onContext);
      window.removeEventListener('click', onPick, true);
    };
  }, []);

  // One tab row for both views. Wiring is pinned first; the arrangements follow.
  // Choosing an arrangement opens it in Arrange; choosing Wiring shows the wiring list.
  const openArrangement = id => {
    if (id !== grouping.id) update(current => selectGrouping(current, id));
    if (mode !== 'arrange') onMode?.('arrange');
  };
  const wiringTab = (
    <span className={`arr-wire${mode === 'wiring' ? ' is-open' : ''}${wiringLocked ? ' is-locked' : ''}`} data-arr-fixed role="presentation">
      <button type="button" role="tab" className="arr-wire-tab" data-testid="mode-wiring" aria-selected={mode === 'wiring'}
              tabIndex={mode === 'wiring' ? 0 : -1}
              title="How it is plugged in: pins, wire order, direction and pixel counts"
              onClick={() => { if (mode !== 'wiring') tabFocusRef.current = 'wiring'; onMode?.('wiring'); }}
              onKeyDown={event => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                tabFocusRef.current = 'arrange';
                onMode?.('arrange');
              }}>
        <span className="arr-wire-icon">{WIRING_TAB_ICON}</span>
        <span className="arr-wire-name">Wiring</span>
      </button>
      <button type="button" className="arr-wire-lock" data-testid="wire-lock" aria-pressed={Boolean(wiringLocked)}
              aria-label={wiringLocked ? 'Unlock wiring' : 'Lock wiring'}
              title={wiringLocked ? 'Wiring is locked. Click to let the pins, order, direction and pixel counts change again.' : 'Lock wiring: freeze the pins, order, direction and pixel counts'}
              onClick={wiringLocked ? onUnlockWiring : onLockWiring}>
        {wiringLocked ? WIRING_LOCK_SHUT : WIRING_LOCK_OPEN}
      </button>
    </span>
  );
  // The switch between Wiring and Arrange. It is fixed at the top of the side panel in both views
  // and is not part of the dock, so it never moves, folds or floats.
  const modeRow = (
    <div className="arr-tabs lyr-modes" data-testid="layers-modes" role="tablist" aria-label="Wiring or Arrange">
      {wiringTab}
      <button type="button" role="tab" className={`arr-tab lyr-mode-tab${mode === 'arrange' ? ' is-open' : ''}`} data-testid="mode-arrange-tab"
              aria-selected={mode === 'arrange'} tabIndex={mode === 'arrange' ? 0 : -1}
              title="Layers, comps and patterns"
              onClick={() => { if (mode !== 'arrange') tabFocusRef.current = 'arrange'; onMode?.('arrange'); }}
              onKeyDown={event => {
                if (event.key !== 'ArrowLeft') return;
                event.preventDefault();
                tabFocusRef.current = 'wiring';
                onMode?.('wiring');
              }}>
        <span className="arr-tab-name">Arrange</span>
      </button>
    </div>
  );
  // The Comps bar (Arrange only): its fold, the open comp's name and the comp actions.
  const compsBar = (
      <div className="pnl-bar" data-testid="comps-titlebar" title="Double-click to fold or unfold"
           onDoubleClick={() => setCompsCollapsed(!compsCollapsed)}>
        <button type="button" className="pnl-fold" data-testid="comps-fold" aria-expanded={!compsFolded} aria-controls="arr-tabs-wrap"
                aria-label={compsFolded ? 'Open the Comps panel' : 'Fold the Comps panel away'} title={compsFolded ? 'Open the Comps panel' : 'Fold the Comps panel away'}
                onClick={() => setCompsCollapsed(!compsCollapsed)} onDoubleClick={event => event.stopPropagation()}>{Icon.chevron}</button>
        <span className="pnl-title">Comps</span>
        <span className="pnl-sub" title={grouping.name}>{grouping.name}</span>
        {!compsFolded && <>
        <button type="button" className="arr-btn arr-btn-bar" data-testid="grouping-comp"
                data-on={inPlaylist ? 'true' : undefined} aria-pressed={inPlaylist}
                aria-label="Play this comp from the playlist" title={inPlaylist ? 'In the playlist. Press to take it out.' : 'Add this comp to the playlist'}
                onClick={toggleComp}>{Icon.comp}</button>
        <button type="button" className="arr-btn arr-btn-bar" data-arr-menu data-arr-menu-button="more" data-testid="grouping-menu"
                aria-haspopup="menu" aria-expanded={menu === 'more'} aria-label="Arrangement actions" title="Arrangement actions"
                onClick={() => setMenu(menu === 'more' ? null : 'more')}>{Icon.more}</button>
        </>}
        <DockBarTools/>
      </div>
  );
  const tabRow = (
<div className="arr-wrap is-top" id="arr-tabs-wrap" data-testid="layers-tabs">
        <div className="arr-tabs" ref={tabsRef} data-testid="arrangement-tabs" role="tablist" aria-label="Comps" data-hide-uses={hideUses ? 'true' : undefined}>
          <div className="arr-strip">
            {shownIndexes.map(index => {
              const item = arrangements[index];
              const open = item.id === grouping.id && mode === 'arrange';
              if (renaming?.kind === 'grouping' && renaming.id === item.id) {
                return <span key={item.id} className={`arr-tab arr-tab-edit${open ? ' is-open' : ''}`}>
                  <NameField value={item.name} label={`New name for ${item.name}`}
                             onCommit={name => {
                               update(current => renameGrouping(current, item.id, name));
                               setStandaloneController(previous => {
                                 const list = previous?.playlist;
                                 const renamed = renamePlaylistComps(list, item.id, name);
                                 return renamed === list ? previous : { ...previous, playlist: renamed };
                               });
                             }} onDone={() => setRenaming(null)}/>
                </span>;
              }
              return <button key={item.id} type="button" role="tab" className={`arr-tab${open ? ' is-open' : ''}`} aria-selected={open}
                             tabIndex={open ? 0 : -1} style={{ '--arr-tint': layerTint(index) }} data-testid={`grouping-${item.id}`} title={item.name} data-has-uses={useCounts.get(item.id) ? 'true' : undefined}
                             onClick={() => { if (mode !== 'arrange') tabFocusRef.current = item.id; openArrangement(item.id); }}
                             onDoubleClick={() => setRenaming({ kind: 'grouping', id: item.id })}
                             onContextMenu={event => compMenu(event, item)}
                             aria-keyshortcuts="F2"
                             onKeyDown={event => {
                               if (event.key === 'F2') { event.preventDefault(); setRenaming({ kind: 'grouping', id: item.id }); return; }
                               const at = shownIndexes.indexOf(index);
                               let target = null;
                               if (event.key === 'ArrowRight') target = arrangements[shownIndexes[(at + 1) % shownIndexes.length]];
                               else if (event.key === 'ArrowLeft') target = arrangements[shownIndexes[(at - 1 + shownIndexes.length) % shownIndexes.length]];
                               else if (event.key === 'Home') target = arrangements[shownIndexes[0]];
                               else if (event.key === 'End') target = arrangements[shownIndexes[shownIndexes.length - 1]];
                               if (!target) return;
                               event.preventDefault();
                               tabFocusRef.current = target.id;
                               openArrangement(target.id);
                             }}>
                <span className="arr-tab-name">{item.name}</span>
                {!hideUses && useCounts.get(item.id) > 0 && (
                  <span className="arr-tab-uses" data-testid={`grouping-uses-${item.id}`}
                        title={`Used by ${useCounts.get(item.id)} playlist ${useCounts.get(item.id) === 1 ? 'entry' : 'entries'}`}>{'▸'}{useCounts.get(item.id)}</span>
                )}
              </button>;
            })}
          </div>
          <div className="arr-fixed">
            {hiddenN > 0 && <button type="button" className="arr-btn arr-overflow" data-testid="grouping-overflow" data-arr-menu data-arr-menu-button="overflow"
                                    aria-haspopup="menu" aria-expanded={menu === 'overflow'} aria-label={`${hiddenN} more arrangements`} title={`${hiddenN} more arrangements`}
                                    onClick={() => setMenu(menu === 'overflow' ? null : 'overflow')}>{'»'}{hiddenN}</button>}
            <button type="button" className="arr-btn" data-arr-fixed data-testid="grouping-add" aria-label="New arrangement"
                    title="New arrangement, a copy of this one" onClick={duplicateArrangement}>{Icon.plus}</button>
          </div>
        </div>
        {menu && menu !== 'ctx' && <div className="arr-menu" ref={menuListRef} role="menu" data-arr-menu
                      data-testid={menu === 'more' ? 'grouping-menu-list' : 'grouping-overflow-list'}
                      aria-label={menu === 'more' ? 'Arrangement actions' : 'More arrangements'}
                      onKeyDown={menuKeyDown}>
          {menu === 'more' ? <>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-empty" onClick={emptyArrangement}
                    title="A comp with no layers: every strip plays on its own, as wired">New empty comp</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-from-pins" onClick={arrangementFromPins}>New from GPIO pins</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="arrange-symmetry"
                    onClick={() => { closeMenu(); openSymmetryOptions(); }}>Symmetry</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="grouping-remove" aria-disabled={arrangementCount < 2 || undefined}
                    title={arrangementCount < 2 ? 'The last arrangement cannot be deleted' : `Delete "${grouping.name}". The strips are not touched.`}
                    onClick={() => {
                      if (arrangementCount < 2) return;
                      closeMenu(true);
                      deleteArrangement(grouping);
                    }}>Delete</button>
          </> : hiddenArrangements.map(item => (
            <button key={item.id} type="button" role="menuitem" className="arr-item" data-testid={`grouping-overflow-${item.id}`} title={item.name}
                    onClick={() => { setMenu(null); tabFocusRef.current = item.id; openArrangement(item.id); }}>{item.name}</button>
          ))}
        </div>}
      </div>
  );

  if (mode === 'wiring') {
    return (
      <section ref={shellRef} className="lyr lyr-shell" data-testid="layers-panel" aria-label="Layers">
        {modeRow}
        <SelectionSection state={state}/>
        <WiringPanel state={state} actionsRef={actionsRef} locked={wiringLocked} reveal={wiringReveal} selectedPin={selectedPin} onSelectPin={setSelectedPin} liveSlot={liveSlot} livePhone={livePhone} onGuideStrip={onGuideStrip}
                     onLock={onLockWiring} onUnlock={onUnlockWiring}
                     continueLive={resumeArrange.current} onOwnerLiveOff={() => { resumeArrange.current = false; }}
                     onOpenOptions={revealStripAdvanced}
                     onCombine={stripIds => {
                       // The combined strip takes the place of the first one in every arrangement.
                       const made = actionsRef?.current?.combine?.(stripIds);
                       if (!made || made.error) return made?.error || 'These strips could not be combined.';
                       update(current => insertStripAfter(current, stripIds[0], made.id), { history: false });
                       return '';
                     }}
                     onSplit={stripId => {
                       // Split where the wiring is set up; the new half stays beside its strip in every arrangement.
                       const made = actionsRef?.current?.split?.(stripId);
                       if (!made) return actionsRef?.current?.splitReason?.(stripId) || 'This strip could not be split.';
                       update(current => insertStripAfter(current, stripId, made), { history: false });
                       // Keep the new half right after its strip on the wire, once the project knows it.
                       requestAnimationFrame(() => requestAnimationFrame(() => {
                         actionsRef?.current?.moveStripsInGpioOrder?.([made], stripId, 'after');
                       }));
                       return '';
                     }}/>
        {selectedPin == null && <StripAdvanced strip={advancedStrip} selectionCount={selectedIds.size} actionsRef={actionsRef} update={update}
                       wiringLocked={wiringLocked} onCutPreview={onCutPreview} reveal={advancedReveal}/>}
        {optionsTarget && (
          <LayerOptions groupings={groupings} resolved={resolved} onEditSwatch={editSwatchFromOptions}
                        target={optionsTarget} onClose={closeOptions} grouping={grouping} groupingId={grouping.id} update={update}
                        stripById={stripById} pinOf={pinOf} gpioColors={gpioColors} hidden={hidden} setHidden={setHidden} wiringLocked={wiringLocked}
                        actionsRef={actionsRef} renameStrip={renameStrip} layerPath={layerPath} onDuplicated={selectNewLayer} mirrorFlipIn={mirrorFlipIn} onCutPreview={onCutPreview}/>
        )}
        {editingSwatch && (
          <SwatchOptions groupings={groupings} update={update} swatchId={editingSwatch} onSwitch={setEditingSwatch} onClose={closeSwatchOptions}/>
        )}
      </section>
    );
  }

  return (
    <section ref={panelRef} className={`lyr${drag || swatchDrag ? ' is-dragging' : ''}`} data-testid="layers-panel" aria-label="Layers"
             onContextMenu={event => { if (!event.defaultPrevented && !event.target.closest?.('input, textarea, [contenteditable="true"]')) event.preventDefault(); }}>
      {modeRow}
      <PanelDock>
      <DockPanel id="patterns" title="Pattern">
      <PatternPanel groupings={groupings} groupingId={grouping.id} target={patternTarget} update={update}
                    recent={recent} onPicked={patternClicked} onEditSwatch={setEditingSwatch} onSwatchContext={swatchMenu}
                    swatchDrag={{ handlers: swatchHandlers, suppressClickRef: swatchSuppressClick, draggingId: swatchDrag?.swatchId }}
                    placed={{ look: placedLook, onToggle: placedToggled, onEdit: placedEdited, onOpen: openPlacedOptions, onOff: removeSelectedOverlay,
                              settings: selectedOverlay && <OverlaySettings overlay={selectedOverlay} grouping={grouping} update={update}
                                                                            onOpen={openPlacedOptions} onRemove={removeSelectedOverlay}/>,
                              presets: presetSwatches(savedOverlayPresets(groupings)),
                              handlers: placedHandlers, draggingId: swatchDrag?.swatchId, overlayId: selectedOverlay?.id || null }}/>
      </DockPanel>

      <DockPanel id="comps" title="Comps" resize={false}>
      {compsBar}
      {!compsFolded && tabRow}
      </DockPanel>

      <DockPanel id="layers" title="Layers">
      <div className="pnl-bar" data-testid="layers-titlebar" title="Double-click to fold or unfold"
           onDoubleClick={() => setTreeCollapsed(!treeCollapsed)}>
        <button type="button" className="pnl-fold" data-testid="layers-fold" aria-expanded={!treeCollapsed} aria-controls="lyr-scroll"
                aria-label={treeCollapsed ? 'Open the Layers panel' : 'Fold the Layers panel away'} title={treeCollapsed ? 'Open the Layers panel' : 'Fold the Layers panel away'}
                onClick={() => setTreeCollapsed(!treeCollapsed)} onDoubleClick={event => event.stopPropagation()}>{Icon.chevron}</button>
        <span className="pnl-title">Layers</span>
        <span className="pnl-sub">{layerCount === 1 ? '1 layer' : `${layerCount} layers`}
          <span className={`lyr-parts${partsOver ? ' is-over' : ''}`} data-testid="layers-parts"
                title={partsProblem ? partsProblem.message : partsOver ? 'A card plays up to 12 parts at once.' : 'Parts this arrangement needs on the card, mirrors included.'}>{` · playing ${partsPlaying} of ${PARTS_AT_ONCE}`}</span>
        </span>
        <DockBarTools/>
      </div>

      {!treeCollapsed && <OverlaysSection grouping={grouping} rowProps={overlayRowProps}/>}

      {!treeCollapsed && <div className="lyr-scroll" id="lyr-scroll"
                              onClick={event => {
                                if (suppressClickRef.current || event.target.closest('[data-layer-ref], [data-overlay-id], button, input, select, textarea')) return;
                                clearSelection();
                                selectOverlay(null);
                              }}>
        {hasLayers && <div className="lyr-tree" role="tree" aria-label="Layers" aria-multiselectable="true"
                                title="Order listed is the order it plays.">
          {visible.map(row => (
            <Fragment key={rowRef(row)}>
              {row.type === 'layer' ? layerRow(row, row.depth) : (stripById.get(row.stripId) ? stripRow(stripById.get(row.stripId), row.depth) : null)}
              {/* Overlays on this layer or strip sit at the top of its children. */}
              {!(row.type === 'layer' && closed.has(row.layer.id)) && overlayRowsOf(rowRef(row), row.depth + 1)}
            </Fragment>
          ))}
        </div>}

        {unsorted.length > 0 && (
          <div className="lyr-unsorted" data-layer-unsorted data-drop={drag?.allowed && drag.drop?.kind === 'unsorted' ? 'into' : undefined}>
            {!hasLayers && (
              <div className="lyr-help">
                <div>
                  <button type="button" className="btn" data-testid="layer-seed-pins" onClick={seedByPin}>One layer per GPIO pin</button>
                  <button type="button" className="btn" onClick={() => newLayer()}>New layer</button>
                </div>
              </div>
            )}
            <div className="lyr-section-head" title="Strips in no layer. Each plays on its own. Drag them into a layer to join it.">
              <span>{hasLayers ? 'Loose strips' : 'Strips'} · {unsorted.length}</span>
            </div>
            <div role="tree" aria-label="Loose strips" aria-multiselectable="true">{unsorted.map(strip => (
              <Fragment key={strip.id}>
                {stripRow(strip, 0)}
                {overlayRowsOf(stripRef(strip.id), 1)}
              </Fragment>
            ))}</div>
          </div>
        )}
        {unsorted.length === 0 && hasLayers && (
          <div className="lyr-unsorted lyr-unsorted-empty" data-layer-unsorted data-drop={drag?.allowed && drag.drop?.kind === 'unsorted' ? 'into' : undefined}>
            <span>Loose strips</span>
          </div>
        )}
        <div className="lyr-tail" data-layer-tail data-drop={drag?.allowed && drag.drop?.kind === 'tail' ? 'tail' : undefined}/>
      </div>}

      {/* Selected artwork lines list here, under the tree, so the rows above never move. */}
      <SelectionSection state={state}/>
      {ledError && <p className="lyr-foot-error" role="alert">{ledError}</p>}
      {mode !== 'wiring' && wiringGuard.showLine(liveWanted) && <CardWiringDiffersLine guard={wiringGuard}/>}
      {mode !== 'wiring' && <LightsStateLine testId="arrange-live-lights-state"
        state={lightsStateOf({ wanted: liveWanted, live, reason: refusal?.text || '' })}/>}

      <div className="lyr-foot lyr-foot-arrange">
        <span className="lyr-foot-count" data-testid="layer-totals" title="Every LED in the project">
          <span data-testid="layer-total-leds">{totalLeds}</span>
          <span className="lyr-foot-unit">LEDs</span>
        </span>
        <button type="button" className="lyr-icon" data-layer-new data-testid="layer-new" aria-label="New layer" title="New layer"
                data-drop={drag?.allowed && drag.drop?.kind === 'new' || undefined} onClick={() => newLayer()}>{Icon.plus}</button>
        <button type="button" className="lyr-icon" data-testid="layer-kaleidoscope"
                aria-pressed={footKalAction?.kind === 'remove'}
                aria-label={kalLabel} title={kalTitle}
                onClick={() => runKaleidoscope(footKalAction)}>
          {Icon.kaleidoscope}
        </button>
        {/* With an overlay selected (and no layer), the bin removes that overlay. */}
        <button type="button" className="lyr-icon lyr-trash" data-testid="layer-delete" data-layer-trash ref={trashRef}
                data-drop={(drag?.allowed && drag.drop?.kind === 'trash') || (swatchDrag && overTrash(swatchDrag)) || undefined}
                disabled={!liveLayerSel.length && !selectedOverlay}
                aria-label={!liveLayerSel.length && selectedOverlay ? `Remove ${selectedOverlay.name}` : 'Delete selected layers'}
                title={!liveLayerSel.length && selectedOverlay ? 'Remove the selected overlay' : 'Delete the selected layers. Their strips go back to Loose strips.'}
                onClick={() => (!liveLayerSel.length && selectedOverlay ? removeSelectedOverlay() : deleteLayers(liveLayerSel))}>{Icon.trash}</button>
      </div>
      </DockPanel>

      <DockPanel id="advanced" title="Advanced">
      <StripAdvanced strip={advancedStrip} selectionCount={selectedIds.size} actionsRef={actionsRef} update={update}
                     wiringLocked={wiringLocked} onCutPreview={onCutPreview} reveal={advancedReveal}/>
      </DockPanel>
      </PanelDock>
      <LiveSwitch slot={liveSlot} phone={livePhone} testId="arrange-live" on={liveWanted}
                  sending={liveWanted && live?.state === 'live' && live?.delivered === true} problem={liveProblem}
                  disabled={live?.state === 'stopping'} blocked={Boolean(liveReason) && !liveWanted}
                  title={liveReason || (liveProblem ? `The lights are not following: ${liveProblem}. Click to try again.` : liveWanted
                    ? 'Live is on: the real strip follows the artwork. Click to stop.'
                    : 'Live: play what the artwork shows on the real strip')}
                  onToggle={() => chooseLive(!liveWanted)}/>

      {optionsTarget && (
        <LayerOptions groupings={groupings} resolved={resolved} onEditSwatch={editSwatchFromOptions}
                        target={optionsTarget} onClose={closeOptions} grouping={grouping} groupingId={grouping.id} update={update}
                      stripById={stripById} pinOf={pinOf} gpioColors={gpioColors} hidden={hidden} setHidden={setHidden} wiringLocked={wiringLocked}
                      actionsRef={actionsRef} renameStrip={renameStrip} layerPath={layerPath} onDuplicated={selectNewLayer} mirrorFlipIn={mirrorFlipIn} onCutPreview={onCutPreview}/>
      )}
      {editingSwatch && (
        <SwatchOptions groupings={groupings} update={update} swatchId={editingSwatch} onSwitch={setEditingSwatch} onClose={closeSwatchOptions}/>
      )}

      {editingPlaced && selectedOverlay && (
        <OverlayOptions overlay={selectedOverlay} grouping={grouping} groupings={groupings} update={update} choices={overlayChoices}
                        sideCount={layoutSymmetry?.sides?.length || 0} onClose={closePlacedOptions}/>
      )}

      {editingSymmetry && (
        <SymmetryOptions symmetry={layoutSymmetry || null} strips={strips} sectionFamilies={state.sectionFamilies || []} actionsRef={actionsRef} onClose={closeSymmetryOptions}/>
      )}

      {swatchDrag && (() => {
        const pattern = swatchDrag.placed ? null : REAL_PATTERN_BY_ID.get(swatchOf(groupings, swatchDrag.swatchId)?.patternId);
        return (
          <div className="ptn-ghost" data-testid="pattern-drag-ghost" style={{ left: swatchDrag.x + 10, top: swatchDrag.y + 10 }} aria-hidden="true">
            <span className="ptn-ghost-chip" style={swatchDrag.placed
              ? { background: swatchDrag.placed.gradient, backgroundSize: '100% 100%', animation: 'none' }
              : pattern?.pal?.length ? { background: `linear-gradient(90deg, ${[...pattern.pal, ...pattern.pal].join(', ')})` } : undefined}/>
            <span className="ptn-ghost-name">{swatchDrag.label}</span>
          </div>
        );
      })()}

      {menu === 'ctx' && ctx && (
        <div className="arr-menu lyr-ctx" ref={menuListRef} role="menu" data-arr-menu data-testid="layer-menu" aria-label="Row actions"
             style={{ left: Math.max(4, Math.min(ctx.x, window.innerWidth - 190)), top: Math.max(4, Math.min(ctx.y, window.innerHeight - 270)) }}
             onKeyDown={menuKeyDown}>
          {ctxItems().map(item => (
            <button key={item.id} type="button" role="menuitem" className="arr-item" data-testid={`layer-menu-${item.id}`}
                    aria-disabled={item.disabled || undefined}
                    onClick={() => { if (item.disabled) return; closeMenu(true); item.run(); }}>{item.label}</button>
          ))}
        </div>
      )}

      {menu === 'kal' && kalMenu && (() => {
        const layer = findLayer(grouping, kalMenu.layerId);
        if (!layer) return null;
        const sides = kaleidoscopeSidesOf(layer);
        const reflects = kaleidoscopeReflects(layer);
        const choose = change => { closeMenu(true); update(current => setKaleidoscope(current, grouping.id, layer.id, change)); };
        return (
          <div className="arr-menu lyr-ctx lyr-kalmenu" ref={menuListRef} role="menu" data-arr-menu data-testid="kaleidoscope-menu" aria-label="Kaleidoscope"
               style={{ left: Math.max(4, Math.min(kalMenu.x, window.innerWidth - 190)), top: Math.max(4, Math.min(kalMenu.y, window.innerHeight - 280)) }}
               onKeyDown={menuKeyDown}>
            {KALEIDOSCOPE_SIDES.map(n => (
              <button key={n} type="button" role="menuitem" className="arr-item" data-testid={`kaleidoscope-sides-${n}`}
                      aria-current={n === sides ? 'true' : undefined} onClick={() => choose({ sides: n })}>{`${n} sides${n === 2 ? ' · mirror' : ''}`}</button>
            ))}
            <button type="button" role="menuitem" className="arr-item" data-testid="kaleidoscope-mode-reflect"
                    aria-current={reflects ? 'true' : undefined} onClick={() => choose({ mode: 'reflect' })}>Reflect</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="kaleidoscope-mode-repeat"
                    aria-current={!reflects ? 'true' : undefined} onClick={() => choose({ mode: 'repeat' })}>Repeat</button>
            <button type="button" role="menuitem" className="arr-item" data-testid="kaleidoscope-remove"
                    onClick={() => { closeMenu(true); update(current => removeKaleidoscope(current, grouping.id, layer.id)); }}>Remove Kaleidoscope</button>
          </div>
        );
      })()}

      {drag && (
        <RowDragGhost drag={drag} slot={dropSlot}>
          {drag.alt && drag.ids.some(isLayerRef) && <span className="lyr-ghost-plus" data-testid="layer-drag-copy">+</span>}
        </RowDragGhost>
      )}
    </section>
  );
}
