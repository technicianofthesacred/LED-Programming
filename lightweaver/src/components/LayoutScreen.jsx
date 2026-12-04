import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import './layout/layout-workspace.css';
import { TbIcon } from './layout/shared/InspectorPrimitives.jsx';
import { svgPt, sampleStripPixels, clampLedCount } from '../lib/layoutGeometry.js';
import { planStarterShapes, distributeLedCounts } from '../lib/primitiveStarters.js';
import { visibleRectFromView } from '../lib/primitiveFit.js';
import { LayoutCanvas } from './layout/canvas/LayoutCanvas.jsx';
import { AddStripTray } from './layout/canvas/AddStripTray.jsx';
import { useAddStripTool } from './layout/hooks/useAddStripTool.js';
import { LayersPanel, LayersLockIcon } from './layout/layers/LayersPanel.jsx';
import { useGroupings } from './layout/hooks/useGroupings.js';
import { activeGrouping } from '../lib/groupings.js';
import { arrangeTints, wiringTints } from './layout/layers/layerTints.js';
import { wiringMarkerColours, wiringMarkerOnArtwork, wiringMarkerWithCut } from '../lib/wiringMarker.js';
import { WireHoverDescription } from './layout/shared/WireHoverDescription.jsx';
import { DrawModePanel } from './layout/modes/DrawModePanel.jsx';
import { SIDE_TAB_STORAGE_KEY, advancedBackLabel, canLeaveDetailsFlow, detailsFlowName, initialSideTab, legacyInspectorDefault, selectionInLayersPanel, shouldRememberSideTab } from '../lib/layoutSideTab.js';
import { WirePlanTools } from './layout/modes/WirePlanTools.jsx';
import { WireBuildSheet } from './layout/wire/WireBuildSheet.jsx';
import { InstallerWiringSheetButton } from './layout/wire/InstallerWiringSheet.jsx';
import { InstallerSetupProgress } from './card/InstallerSetupProgress.jsx';
import { openCardFlow } from '../lib/cardFlowEntry.js';
import { useSymmetryRevealRequest } from './layout/canvas/mirrorEcho.js';
import { useLayoutState } from './layout/hooks/useLayoutState.js';
import { useProject } from '../state/ProjectContext.jsx';
import { classifyCardChanges, cardStatusAsConfig } from '../lib/cardDeployment.js';
import { cardPixelAllocationNeedsTest } from '../lib/cardPushClient.js';
import { getCardLinkState } from '../lib/cardLink.js';
import {
  createDefaultKaleidoscope,
  deriveReflectionPointIndices,
  nudgeKaleidoscopePoint,
  nudgeKaleidoscopeStart,
  setKaleidoscopePointCount,
} from '../lib/kaleidoscope.js';
import { reflectionEditorPoints, removeReflectionPoint } from '../lib/reflectionEdit.js';
import { useKaleidoscopeCalibration } from './layout/hooks/useKaleidoscopeCalibration.js';
import { estimateWiringFrameTiming } from '../lib/wiringFrameTiming.js';
import { normalizeCardLedType } from '../lib/cardHardwareContract.js';
import { DEFAULT_STANDALONE_LED } from '../lib/standaloneController.js';
import { createStudioRouteStore, isLayoutSpecsRoute } from '../lib/studioRoute.js';
import { STRIP_DISCOVERY_ROUTE } from '../lib/cardAction.js';
import { lifecycleLabel } from '../lib/projectLifecycle.js';
import { takeLedTotal } from '../lib/ledCountHandoff.js';
import { displayStripName } from '../lib/stripLabels.js';

// Wiring and Arrange are two modes of the Layers panel. The mode and the wiring
// lock are remembered per project; the switch that picks them lives here, in the
// side column's top row.
const projectKey = projectId => String(projectId || 'default');
const modeKey = projectId => `lw_layout_mode:${projectKey(projectId)}`;
const lockKey = projectId => `lw_layout_wiring_locked:${projectKey(projectId)}`;
function readMode(projectId) {
  try {
    const value = window.localStorage.getItem(modeKey(projectId));
    return value === 'wiring' || value === 'arrange' ? value : null;
  } catch { return null; }
}
function readLocked(projectId) {
  try { return window.localStorage.getItem(lockKey(projectId)) === '1'; } catch { return false; }
}
function writeMode(projectId, mode) {
  try { window.localStorage.setItem(modeKey(projectId), mode); } catch { /* Kept in memory for this visit. */ }
}
function writeLocked(projectId, locked) {
  try { if (locked) window.localStorage.setItem(lockKey(projectId), '1'); else window.localStorage.removeItem(lockKey(projectId)); } catch { /* Kept in memory for this visit. */ }
}

const PHONE_QUERY = '(max-width: 600px)';
function usePhoneWidth() {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia(PHONE_QUERY);
    const onChange = event => setPhone(event.matches);
    setPhone(query.matches);
    if (query.addEventListener) query.addEventListener('change', onChange);
    else query.addListener(onChange);
    return () => {
      if (query.removeEventListener) query.removeEventListener('change', onChange);
      else query.removeListener(onChange);
    };
  }, []);
  return phone;
}

function SelectedStripSpecs({ strip, sectionFamilies, wiring, ledType }) {
  const openChipsetSettings = event => {
    const specsBody = event.currentTarget.closest('.la-specs-body');
    const tools = specsBody?.querySelector('[data-testid="advanced-installation-tools"]');
    if (!tools) return;
    tools.open = true;
    tools.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    window.requestAnimationFrame(() => tools.querySelector('summary')?.focus());
  };
  // Chipset is project-wide, so it reads the same whether or not a strip is selected.
  const chipset = (
    <div><dt>Chipset</dt><dd>{ledType}<button type="button" className="la-specs-inline-action" onClick={openChipsetSettings} aria-label="Change project chipset">Change</button></dd></div>
  );
  if (!strip) return (
    <section className="la-selected-specs" aria-label="Selected strip specs">
      <dl>{chipset}</dl>
    </section>
  );

  const runs = wiring.runs.filter(run => run.type === 'strip' && run.source?.stripId === strip.id);
  const run = runs.length === 1 ? runs[0] : null;
  const firstLight = !run
    ? '—'
    : run.seamLed != null
      ? String(run.seamLed + 1)
      : run.physicalDirection === 'source-reverse' ? String(strip.pixelCount) : '1';

  return (
    <section className="la-selected-specs" aria-label={`Selected strip specs for ${displayStripName(strip, sectionFamilies)}`}>
      <dl>
        <div><dt>{displayStripName(strip, sectionFamilies)}</dt><dd>{strip.pixelCount} LEDs</dd></div>
        <div><dt>First light</dt><dd data-testid={`strip-first-led-${strip.id}`}>{firstLight}</dd></div>
        {chipset}
      </dl>
    </section>
  );
}

// ── Main component ─────────────────────────────────────────────────────────
// All state, handlers, derived memos and effects live in useLayoutState() and
// its composed concern hooks (src/components/layout/hooks/*). This component is
// the thin composition: chrome toolbar + <LayoutCanvas/> + the per-mode panel.
// The full useLayoutState() bundle is passed straight through to DrawModePanel
// as a single `state` prop (that panel references nearly the entire bundle).

export function LayoutScreen({ connected, cardHost, onConnectCard, onOpenConnectionCenter }) {
  const state = useLayoutState();
  const phone = usePhoneWidth();
  // The URL is the only store of the installer guide: read it live and end the
  // guide by rewriting it through the route store (never a second flag).
  const routeStore = useMemo(() => createStudioRouteStore(window), []);
  const routeHash = useSyncExternalStore(routeStore.subscribe, routeStore.read, routeStore.read);
  const setupRoute = new URLSearchParams(routeHash.slice(1));
  const installerSetup = setupRoute.get('installer') === '1';
  const installedOnCard = lifecycleLabel(useProject().projectLifecycle || {}) === 'Installed on card';
  const endInstallerGuide = useCallback(() => {
    const next = new URLSearchParams(routeStore.read().slice(1));
    next.delete('installer');
    next.delete('sheet');
    routeStore.replace(`#${next.toString()}`);
  }, [routeStore]);
  // The handoff route (`next=patterns`) means "continue to Patterns once the
  // project is on the card". When it already is, the guide has nothing left to
  // guide, except on the completion sheet, which the owner is still reading.
  useEffect(() => {
    if (installerSetup && installedOnCard && setupRoute.get('next') === 'patterns' && setupRoute.get('sheet') !== '1') endInstallerGuide();
  }); // eslint-disable-line react-hooks/exhaustive-deps
  const saveInToolbar = !phone && !installerSetup;
  const showInstallerSheet = installerSetup && setupRoute.get('sheet') === '1';
  // Card Home's Lights row hands a new total here (lib/ledCountHandoff.js):
  // apply it with Layout's own setter, then, once the counted strips have
  // rendered, continue to Save to card exactly as the button below does.
  const [handoffSave, setHandoffSave] = useState(false);
  const handoffTakenRef = useRef(false);
  useEffect(() => {
    if (handoffTakenRef.current) return;
    handoffTakenRef.current = true;
    const total = takeLedTotal();
    if (total == null) return;
    const result = state.setTotalLedCount?.(total);
    if (result?.ok) setHandoffSave(true);
  }, [state]);
  useEffect(() => {
    if (!handoffSave) return undefined;
    // A new count re-derives the wiring runs over the next renders. Save only
    // once Layout has gone quiet, or the install would be prepared from a
    // project that is still changing (and cancel itself). `state` is a new
    // object on every render, so each render restarts the wait.
    const timer = setTimeout(() => {
      setHandoffSave(false);
      openCardFlow('install-project', { startProjectInstall: true });
    }, 600);
    return () => clearTimeout(timer);
  }, [handoffSave, state]);
  // The inspector owns the pin, count, flip and split handlers; the Layers panel calls them through this.
  const wiringActionsRef = useRef(null);
  // The frame the canvas is drawing, kept for the Arrange "On the lights" stream.
  const liveFrameRef = useRef(null);
  // Where the Layers panel puts its Live switch: in the toolbar, after the LEDs button.
  const [liveSlot, setLiveSlot] = useState(null);
  // The strip the guided placement in Wiring is lighting, or null.
  const [guideStripId, setGuideStripId] = useState(null);
  // Where Strip options would cut a strip ({ stripId, afterLed }) while its Divide at LED field is in use, or null.
  const [cutPreview, setCutPreview] = useState(null);
  // The side column reads two ways: the new panel (Wiring or Arrange) and
  // Advanced (the older inspector). Owners open on the new panel every time;
  // Advanced is a visit that is not remembered. The older browser specs still
  // expect the inspector first, so the test server sets legacyDefault (see
  // lib/layoutSideTab.js and the Playwright configs).
  // A browser can ask for the owner layout with lw_layout_owner_mode (the
  // owner-tool browser specs do), which wins over the build switch.
  const [legacyDefault] = useState(() => {
    let storage = null;
    try { storage = window.localStorage; } catch { /* Optional. */ }
    return legacyInspectorDefault(import.meta.env, storage);
  });
  const [sideTab, setSideTabState] = useState(() => {
    let stored = null;
    try { stored = window.localStorage.getItem(SIDE_TAB_STORAGE_KEY); } catch { /* Optional. */ }
    return initialSideTab({ stored, legacyDefault });
  });
  const setSideTab = next => {
    setSideTabState(next);
    if (!shouldRememberSideTab({ legacyDefault })) return;
    try { window.localStorage.setItem(SIDE_TAB_STORAGE_KEY, next); } catch { /* Optional. */ }
  };
  // A pattern swatch being dragged (hover halo on the canvas) and one that just
  // landed (the run along the strips). LayersPanel writes both, LayoutCanvas draws them.
  const [patternDrop, setPatternDrop] = useState(null);
  const [patternLanded, setPatternLanded] = useState(null);
  const [shapesOpen, setShapesOpen] = useState(false);
  const [previewToolsOpen, setPreviewToolsOpen] = useState(false);
  const previewTrigger = useRef(null);
  const shapesTrigger = useRef(null);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
  useEffect(() => {
    if (showInstallerSheet) setInspectorCollapsed(false);
  }, [showInstallerSheet]);
  const specsDeepLink = typeof window !== 'undefined' && isLayoutSpecsRoute(window.location.hash);
  const [specsOpen, setSpecsOpen] = useState(specsDeepLink);
  const [specsAttention, setSpecsAttention] = useState(false);
  const specsButtonRef = useRef(null);
  const specsPanelRef = useRef(null);
  useEffect(() => {
    if (!specsDeepLink || typeof window === 'undefined' || !window.matchMedia('(max-width: 600px)').matches) return;
    const frame = requestAnimationFrame(() => specsPanelRef.current?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [specsDeepLink]);
  const closeSpecs = () => {
    setSpecsOpen(false);
    requestAnimationFrame(() => specsButtonRef.current?.focus());
  };
  const closeShapes = () => {
    setShapesOpen(false);
    shapesTrigger.current?.focus({ preventScroll: true });
  };
  const [firstLedPicker, setFirstLedPicker] = useState(null);
  const [firstLedError, setFirstLedError] = useState(null);
  const [firstLedMarkerRunId, setFirstLedMarkerRunId] = useState(null);
  const [kaleidoscopeEditor, setKaleidoscopeEditor] = useState(null);
  // Live values from the starter panel ({ shape, ledCount, density, lengthM }
  // or null) — drives the ghost preview of the primitive on the canvas.
  const [starterPreview, setStarterPreview] = useState(null);
  const { wiring, compiledWiring, updateWiring, standaloneController, projectId, projectLifecycle } = useProject();
  const { maximumFps, longestOutputSetsLimit } = estimateWiringFrameTiming(compiledWiring);
  const showRefreshWarning = !inspectorCollapsed && maximumFps !== null && maximumFps < 30;
  const refreshWarning = showRefreshWarning && (
    <p className="la-refresh-warning" id="layout-refresh-warning" data-testid="layout-refresh-warning" role="status">
      <strong>Estimated maximum of {maximumFps.toFixed(1)} fps.</strong>{' '}
      {longestOutputSetsLimit
        ? 'Split the longest run across outputs for smoother motion.'
        : 'Use fewer LEDs per card for smoother motion.'}
    </p>
  );
  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const targetId = params.get('focusTarget');
    if (!targetId || params.get('screen') !== 'layout') return;
    if (params.get('project') === projectId && params.get('generation') === String(projectLifecycle?.generation ?? 0)) {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        [...document.querySelectorAll('[data-testid="edit-pattern-details"]')]
          .find(button => button.dataset.targetId === targetId)?.focus();
        if (document.activeElement?.matches?.('[data-testid="edit-pattern-details"]')) return;
        [...document.querySelectorAll('[data-testid="layout-section-pattern-action"]')]
          .find(button => button.dataset.targetId === targetId)?.focus();
      }));
    }
    params.delete('focusTarget');
    params.delete('project');
    params.delete('generation');
    window.history.replaceState(null, '', `#${params.toString()}`);
  }, [projectId, projectLifecycle?.generation]);
  const changeSectionPattern = ({ targetId, stripId }) => {
    const params = new URLSearchParams({
      screen: 'pattern',
      target: targetId,
      project: projectId,
      generation: String(projectLifecycle?.generation ?? 0),
      returnStrip: stripId || '',
    });
    window.location.hash = `#${params.toString()}`;
  };
  // Reuses classifyCardChanges (src/lib/cardDeployment.js) — the same
  // function that decides `prepared.changes` for an actual push — purely to
  // choose which sentence to show, never to gate the button. hardwareFacts()
  // inside it deliberately ignores pixel count. Use the same additional
  // capacity check as the card save to describe a larger allocation as a
  // light test. Ordinary length-only edits still save and reboot (F14).
  // `getCardLinkState()`
  // is read as a plain snapshot (same pattern CardPushControl already uses
  // for its transport check) — stale by at most a render, which is fine for
  // an informational line that never decides anything.
  const layoutChangeKind = useMemo(() => {
    const readiness = getCardLinkState()?.readiness;
    if (!readiness || !standaloneController?.outputs?.length) return null;
    if (cardPixelAllocationNeedsTest(readiness, { led: { outputs: compiledWiring.outputs } })) return 'hardware';
    // This sentence only compares pins, count and power, so the card's runs
    // are left out; the next config below carries none either.
    const previousConfig = cardStatusAsConfig({
      ...readiness,
      outputs: (readiness.outputs || []).map(({ segments, ...output }) => output),
    });
    const nextConfig = {
      led: {
        outputs: standaloneController.outputs.map((output, index) => ({
          id: output.id || `out${index + 1}`,
          pin: Number(output.pin),
        })),
        maxMilliamps: Number(standaloneController.led?.maxMilliamps),
        colorOrder: standaloneController.led?.colorOrder,
        outputGammaEnabled: standaloneController.led?.outputGammaEnabled,
        outputGammaValue: standaloneController.led?.outputGammaValue,
        calibration: standaloneController.led?.calibration,
      },
    };
    return classifyCardChanges(previousConfig, nextConfig, readiness.capabilities).kind;
  }, [compiledWiring, standaloneController]);
  const {
    // context passthroughs + composer-level derived (chrome + canvas only)
    strips, layers, hidden,
    viewBox, svgText,
    selectStrip, toggleStripSel, togglePathSelection,
    layoutHistLen, layoutFutLen,
    doUndo, doRedo,
    selLayer, existingStrip,
    selStripId, selectedStripIds,
    pathSel,
    selectedPathDecorations,
    totalLeds,
    svgRef, artworkRef, vpRef,
    // artwork
    artworkHTML,
    setHoveredLayerId, hoveredSubPathId, setHoveredSubPathId,
    // wire
    wireOverlayMode, setWireOverlayMode,
    svgWireGeometry, svgWireSource, svgWireMessage, activateSvgWirePort, cancelSvgWire,
    chopStripAtEvent,
    // canvas + preview
    showLight, toggleShowLight, previewPlaying, togglePreviewPlaying, showLeds, setShowLeds,
    effectiveShowLight, glowStdDev,
    drawMode, setDrawMode, waypoints, ghostPt, setGhostPt,
    ghostD,
    zoom, zoomByFactor, isPanning, spaceRef, resetView,
    computedViewBox, vbScale, rubberBand, cursorSvgPt,
    startStripMove, movingStripIds, stripDragSuppressClickRef,
    handleSvgMouseDown, handleSvgClick, handleSvgDblClick, handleSvgMouseMove,
    handleSvgMouseUp, handleSvgMouseLeave, handleContextMenu, handleWheel,
    isEditingGesture, layoutPatternFrame, layoutPreviewError, retryLayoutPreview, stripSamples, stripArrows,
    visibleWirePathCanvasSegments, wireRouteJumps, wireCutMarkers,
    // import
    dragOver, fileRef,
    handleFile: importFromPicker, handleDragOver, handleDragLeave, handleDrop: importFromDrop,
    // mode (Draw | Wire)
    mode, setMode,
  } = state;

  const selectedSpecsStrip = strips.find(strip => strip.id === selStripId) || null;
  const selectedSpecsLedType = normalizeCardLedType(
    standaloneController?.led?.type,
    DEFAULT_STANDALONE_LED.type,
  );

  // Mode and lock, per project. Until a mode is chosen: Wiring for a project with
  // nothing arranged yet and wiring still open, Arrange otherwise. A comp Studio
  // filled by itself (one layer per GPIO) is not an arrangement yet, so drawing
  // the first strip does not jump away from Wiring.
  const [groupings] = useGroupings(projectId, strips);
  const openComp = activeGrouping(groupings);
  const hasLayers = openComp.layers.length > 0 && !openComp.seeded;
  const [modeStore, setModeStore] = useState(() => ({ key: projectKey(projectId), mode: readMode(projectId), locked: readLocked(projectId) }));
  const modeNow = modeStore.key === projectKey(projectId)
    ? modeStore
    : { key: projectKey(projectId), mode: readMode(projectId), locked: readLocked(projectId) };
  const wiringLocked = modeNow.locked;
  const layersMode = modeNow.mode ?? (!hasLayers && !wiringLocked ? 'wiring' : 'arrange');
  const changeLayersMode = (nextMode, nextLocked = wiringLocked) => {
    writeMode(projectId, nextMode);
    writeLocked(projectId, nextLocked);
    setModeStore({ key: projectKey(projectId), mode: nextMode, locked: nextLocked });
  };

  const beginFirstLedPicker = stripId => {
    selectStrip(stripId);
    setFirstLedError(null);
    setFirstLedPicker({ stripId, ledIndex: null });
  };
  const cancelFirstLedPicker = () => {
    setFirstLedError(null);
    setFirstLedPicker(null);
  };
  const pickFirstLed = (stripId, ledIndex) => {
    if (firstLedPicker?.stripId !== stripId) return;
    const strip = strips.find(item => item.id === stripId);
    if (!strip?.pixels?.[ledIndex]) {
      setFirstLedError({ stripId, message: 'That light is outside this strip.' });
      return;
    }
    let pickedRunId = null;
    const result = updateWiring(draft => {
      if (draft.locked) {
        draft.locked = false;
        draft.verified = false;
        draft.runs.forEach(run => { run.verified = false; });
      }
      const runs = draft.runs.filter(item => item.type === 'strip' && item.source?.stripId === stripId);
      if (!runs.length) throw new Error('This strip is not connected to a GPIO output yet.');

      // A normal Draw strip owns one complete run. LED-count and size edits can
      // leave that run's old range behind, so repair it before validation.
      // Advanced split strips remain split; the clicked LED identifies the run.
      let run;
      if (runs.length === 1) {
        [run] = runs;
        run.source.from = 0;
        run.source.to = strip.pixels.length - 1;
      } else {
        run = runs.find(item => ledIndex >= item.source.from && ledIndex <= item.source.to);
      }
      if (!run) throw new Error('That light is not covered by this strip’s wiring runs.');
      pickedRunId = run.id;
      run.seamLed = ledIndex;
    }, { changeKind: 'seam' });
    if (!result.ok) {
      setFirstLedError({ stripId, message: result.errors?.[0]?.message || 'The first LED could not be changed.' });
      return;
    }
    setFirstLedMarkerRunId(pickedRunId);
    setFirstLedError(null);
    setFirstLedPicker(null);
  };

  const markerRun = wiring.runs.find(run => run.id === firstLedMarkerRunId && run.type === 'strip' && run.source.stripId === selStripId);

  const updateKaleidoscope = (stripId, next, options) => {
    state.updateStripKaleidoscope(stripId, next, options);
    setKaleidoscopeEditor(current => current?.stripId === stripId
      ? { ...current, error: null }
      : current);
  };
  const openKaleidoscope = (stripId, replacement = null) => {
    const strip = strips.find(item => item.id === stripId);
    if (!strip || strip.pixelCount < 2) return;
    if (!strip.kaleidoscope && !reflectionEditorPoints(strip).length) updateKaleidoscope(
      stripId,
      replacement || createDefaultKaleidoscope(strip.pixelCount),
    );
    selectStrip(stripId);
    setKaleidoscopeEditor(current => current?.stripId === stripId
      ? null
      : { stripId, mode: 'open', selectedPointIndex: 0, error: null });
  };
  const changeKaleidoscopeCount = (stripId, count) => {
    const strip = strips.find(item => item.id === stripId);
    if (reflectionEditorPoints(strip).length === 1) {
      updateKaleidoscope(stripId, { enabled: true, pointCount: 2, startLed: strip.reflectionPointDraft, offsets: [0, 0] });
      return;
    }
    if (!strip?.kaleidoscope) return;
    if (count !== strip.kaleidoscope.pointCount
      && strip.kaleidoscope.offsets.some(offset => offset !== 0)
      && !window.confirm('Changing the point count resets your fine-tuned LED spacing. Continue?')) return;
    try {
      updateKaleidoscope(stripId, setKaleidoscopePointCount(strip.kaleidoscope, strip.pixelCount, count));
      setKaleidoscopeEditor(current => ({ ...current, selectedPointIndex: 0 }));
    } catch (error) {
      setKaleidoscopeEditor(current => ({ ...current, error: error.message }));
    }
  };
  const removeKaleidoscopePoint = (stripId, pointIndex) => {
    const strip = strips.find(item => item.id === stripId);
    const next = removeReflectionPoint(strip, pointIndex);
    updateKaleidoscope(stripId, next.kaleidoscope, { reflectionPointDraft: next.reflectionPointDraft });
    setKaleidoscopeEditor(current => ({ ...current, selectedPointIndex: 0, error: null }));
  };
  // Removes every reflection point of a strip, so it plays straight. The same
  // write as removing the last point by hand, without the one-by-one clicks.
  const clearReflection = stripId => {
    updateKaleidoscope(stripId, null, { reflectionPointDraft: null });
    setKaleidoscopeEditor(current => (current?.stripId === stripId ? null : current));
  };
  const nudgeKaleidoscopeSet = (stripId, delta) => {
    const strip = strips.find(item => item.id === stripId);
    if (reflectionEditorPoints(strip).length === 1) {
      updateKaleidoscope(stripId, null, { reflectionPointDraft: ((strip.reflectionPointDraft + delta) % strip.pixelCount + strip.pixelCount) % strip.pixelCount });
      return;
    }
    if (!strip?.kaleidoscope) return;
    updateKaleidoscope(stripId, nudgeKaleidoscopeStart(strip.kaleidoscope, strip.pixelCount, delta));
  };
  const moveKaleidoscopePoint = (stripId, pointIndex, ledIndex, { recordHistory = true } = {}) => {
    const strip = strips.find(item => item.id === stripId);
    if (reflectionEditorPoints(strip).length === 1) {
      updateKaleidoscope(stripId, null, { recordHistory, reflectionPointDraft: ((ledIndex % strip.pixelCount) + strip.pixelCount) % strip.pixelCount });
      return true;
    }
    if (!strip?.kaleidoscope) return false;
    const points = deriveReflectionPointIndices(strip.kaleidoscope, strip.pixelCount);
    let delta = ledIndex - points[pointIndex];
    if (delta > strip.pixelCount / 2) delta -= strip.pixelCount;
    if (delta < -strip.pixelCount / 2) delta += strip.pixelCount;
    const result = nudgeKaleidoscopePoint(strip.kaleidoscope, strip.pixelCount, pointIndex, delta);
    if (!result.ok) {
      setKaleidoscopeEditor(current => ({ ...current, error: result.error?.message || 'That point cannot move there.' }));
      return false;
    }
    updateKaleidoscope(stripId, result.value, { recordHistory });
    return true;
  };
  const pickKaleidoscopeLed = (stripId, ledIndex, pointIndex = null, options) => {
    const strip = strips.find(item => item.id === stripId);
    if (!reflectionEditorPoints(strip).length || kaleidoscopeEditor?.stripId !== stripId) return false;
    if (kaleidoscopeEditor.mode === 'pick' && pointIndex == null) {
      if (strip.kaleidoscope) updateKaleidoscope(stripId, { ...strip.kaleidoscope, startLed: ledIndex });
      else moveKaleidoscopePoint(stripId, 0, ledIndex, options);
      setKaleidoscopeEditor(current => ({ ...current, mode: 'open' }));
      return true;
    }
    const selected = pointIndex ?? kaleidoscopeEditor.selectedPointIndex;
    return moveKaleidoscopePoint(stripId, selected, ledIndex, options);
  };
  const kaleidoscopeCalibration = useKaleidoscopeCalibration({
    editor: kaleidoscopeEditor,
    strips,
    compiledWiring,
    connected,
    host: cardHost,
    selectedStripId: selStripId,
    layoutMode: mode,
  });

  // Ghost preview of the starter primitive: only while the starter panel is
  // actually shown, and never for Free draw (no geometry until drawn). The
  // geometry mirrors createStarterPrimitive exactly (same definition + sizing
  // helpers) so pressing Create causes no visual jump.
  // Owners add strips with one tool (Pen plus six shapes, dragged out to size);
  // the legacy test layout keeps the Draw and Shapes buttons as they were.
  const addStrip = useAddStripTool({
    state, enabled: !legacyDefault, wiring, standaloneController, wiringActionsRef,
    suspended: Boolean(firstLedPicker) || Boolean(kaleidoscopeEditor),
  });
  // Drawing that belongs to the older inspector: the pen is the tool's own.
  const legacyDrawMode = drawMode && !addStrip.penActive;
  const starterGhostVisible = state.starterLayoutActive && mode === 'draw' && !drawMode && !state.pendingDraw;
  const starterGhost = useMemo(() => {
    if (!starterGhostVisible || !starterPreview || starterPreview.shape === 'free') return null;
    const count = clampLedCount(starterPreview.ledCount);
    const reelDensity = Number.isFinite(starterPreview.density) && starterPreview.density > 0
      ? starterPreview.density
      : state.density;
    const physicalLength = Number.isFinite(starterPreview.lengthM) && starterPreview.lengthM > 0
      ? starterPreview.lengthM
      : count / reelDensity;
    // Same plan the Create button uses, so pressing it causes no visual jump.
    const plan = planStarterShapes({
      type: starterPreview.shape,
      visible: visibleRectFromView(viewBox, { zoom: state.zoom, panX: state.panX, panY: state.panY }),
      lengthM: physicalLength,
      pxPerMm: state.pxPerMm,
    });
    const counts = distributeLedCounts(count, plan.strips.map(planned => planned.svgLength));
    return {
      pathData: plan.strips.map(planned => planned.pathData).join(' '),
      pixels: plan.strips.flatMap((planned, index) => sampleStripPixels(planned.pathData, counts[index])),
    };
  }, [starterGhostVisible, starterPreview, viewBox, state.density, state.pxPerMm, state.zoom, state.panX, state.panY]);

  const starterStripsSuppressed = state.starterLayoutActive && mode === 'draw';
  // Anything that needs the inspector's own controls shows Details while it lasts.
  const layersAvailable = !state.starterLayoutActive && strips.length > 0;
  // Selected artwork lines and an unmapped artwork layer are shown inside the
  // Layers panel (owners always; the legacy test server once Layers is chosen).
  // Otherwise they still bring up the older inspector, as they always did.
  const selectionRule = selectionInLayersPanel({ legacyDefault, sideTab });
  const detailsNeeded = shapesOpen || legacyDrawMode || Boolean(state.pendingDraw) || Boolean(firstLedPicker)
    || Boolean(kaleidoscopeEditor)
    || (!selectionRule && (pathSel.length > 0 || Boolean(selLayer && !existingStrip)));
  // Owners have no Advanced tab: the new panels are the only home, and the old
  // inspector shows by itself only for the flows that need it (detailsNeeded).
  const wantsLayers = sideTab === 'layers' || !legacyDefault;
  const showLayers = layersAvailable && wantsLayers && !detailsNeeded;
  const detailsPressed = !specsOpen && !showLayers;
  // True only while the Layers panel is on screen to carry the selection; the
  // older inspector's own selection blocks stand down then.
  const selectionInPanel = selectionRule && showLayers && !specsOpen;
  // Owners have no Advanced tab. When the old inspector shows, it shows for a
  // flow, and the bar names that flow. Drawing and naming a new strip have
  // their own Cancel, so Back appears only for flows it can end.
  const detailsFlow = detailsFlowName({
    firstLedPicker: Boolean(firstLedPicker), kaleidoscopeEditor: Boolean(kaleidoscopeEditor), pendingDraw: Boolean(state.pendingDraw),
    drawMode: legacyDrawMode, shapesOpen, pathSelected: pathSel.length > 0,
  });
  const canLeaveFlow = canLeaveDetailsFlow({ drawMode: legacyDrawMode, pendingDraw: Boolean(state.pendingDraw) });
  const leaveDetailsFlow = () => {
    if (firstLedPicker) cancelFirstLedPicker();
    if (kaleidoscopeEditor) setKaleidoscopeEditor(null);
    if (pathSel.length > 0 || (selLayer && !existingStrip)) state.clearLayoutSelection?.();
  };
  const chooseLayersMode = nextMode => {
    setShapesOpen(false);
    setSpecsOpen(false);
    setSideTab('layers');
    changeLayersMode(nextMode);
  };
  // Importing artwork into a piece with no strips wires every drawable layer to
  // its own GPIO and shows Wiring. The arm records the layers present at the
  // start, so only the layers this import brings in can fire it, once. A piece
  // that already has strips keeps the reference-paths flow and its confirms.
  const autoWireRef = useRef(null);
  const armAutoWire = () => {
    // An import always starts the piece over (it asks first when there is one),
    // so every successful import ends with new layers and no strips.
    if (installerSetup) return;
    autoWireRef.current = { layers };
  };
  const runImport = async importFn => {
    armAutoWire();
    try { await importFn(); } finally {
      const armed = autoWireRef.current;
      // Failed, cancelled or empty imports leave the layers untouched: stand down.
      if (armed) setTimeout(() => { if (autoWireRef.current === armed) autoWireRef.current = null; }, 1000);
    }
  };
  const handleFile = e => runImport(() => importFromPicker(e));
  const handleDrop = e => runImport(() => importFromDrop(e));
  useEffect(() => {
    const armed = autoWireRef.current;
    if (!armed || layers === armed.layers) return;
    autoWireRef.current = null;
    if (installerSetup || strips.length > 0) return;
    if (!layers.some(layer => layer.pathData)) return;
    state.addAllStrips({ history: false });
    chooseLayersMode('wiring');
  }); // eslint-disable-line react-hooks/exhaustive-deps
  // Colour on the artwork follows the panel that is showing: layer colours in
  // Arrange, alternating GPIO tones in Wiring. Nothing else shows tints.
  const tintsActive = showLayers && !specsOpen;
  const stripTints = useMemo(() => {
    if (!tintsActive) return null;
    if (layersMode === 'wiring') return wiringTints(state.gpioColors);
    return arrangeTints(activeGrouping(groupings), strips, state.gpioColors).stripTints;
  }, [tintsActive, layersMode, state.gpioColors, groupings, strips]);
  // While counting pixels in Wiring: the picked strips show white with a blue first
  // and red last pixel on the artwork (none picked: every strip), whatever the Light toggle says.
  const wiringMarker = useMemo(() => {
    // Dividing at an LED shows the cut, in either mode: white up to it, red on the LED after it.
    if (tintsActive && cutPreview) {
      const cut = wiringMarkerWithCut(strips, cutPreview);
      if (cut) return cut;
    }
    if (!tintsActive || layersMode !== 'wiring') return null;
    // One strip (the guide's), several (a pin under test), or every strip (Check wiring).
    // Drawn as the real strip shows it, so a flipped strip's blue moves to its other end.
    const marked = (Array.isArray(guideStripId) ? guideStripId : guideStripId ? [guideStripId] : []).filter(id => strips.some(strip => strip.id === id));
    if (marked.length) return wiringMarkerOnArtwork(wiringMarkerColours(strips, { selectedIds: new Set(marked) }), compiledWiring);
    return wiringMarkerOnArtwork(wiringMarkerColours(strips, { selectedIds: new Set([...(selectedStripIds || []), selStripId].filter(Boolean)) }), compiledWiring);
  }, [tintsActive, layersMode, strips, selectedStripIds, selStripId, guideStripId, cutPreview, compiledWiring]);
  const canvasStrips = starterStripsSuppressed ? [] : strips;
  const canvasProps = {
    liveFrameRef,
    refs: { svgRef, artworkRef, vpRef, spaceRef, stripDragSuppressClickRef },
    strips: canvasStrips, layers, hidden, gpioColors: state.gpioColors, stripTints,
    sectionFamilies: state.sectionFamilies,
    starterGhost,
    viewBox, computedViewBox, vbScale, svgText, artworkHTML, totalLeds: starterStripsSuppressed ? 0 : totalLeds,
    selection: { selStripId, selectedStripIds, selLayer, pathSel, selectedPathDecorations, existingStrip },
    lightPreview: {
      effectiveShowLight, effectiveGlowMode: state.effectiveGlowMode === 'dots' ? 'dots' : 'center', glowStdDev: 1.6, directedGlow: false,
      showHeat: false, showLeds, layoutPatternFrame, layoutPreviewError, retryLayoutPreview, stripSamples, stripArrows,
      patternDrop, patternLanded, wiringMarker,
    },
    wire: {
      wireOverlayMode, visibleWirePathCanvasSegments, wireRouteJumps, wireCutMarkers,
      svgWireGeometry, svgWireSource, svgWireMessage, activateSvgWirePort, cancelSvgWire,
      wiring, compiledWiring,
      firstLedPicker,
      onFirstLedPick: pickFirstLed,
      // Wiring with one strip picked: Reverse sits beside its LED 1 on the artwork.
      countChipStripId: (() => {
        if (!tintsActive || layersMode !== 'wiring' || wiringLocked) return null;
        const picked = [...new Set([...(selectedStripIds || []), selStripId].filter(Boolean))];
        return picked.length === 1 ? picked[0] : null;
      })(),
      reverseInfo: stripId => wiringActionsRef.current?.flipInfo?.(stripId) || { flipped: false, reason: '' },
      onStripReverse: stripId => wiringActionsRef.current?.flip?.(stripId),
      kaleidoscopeEditor: reflectionEditorPoints(strips.find(strip => strip.id === kaleidoscopeEditor?.stripId)).length
        ? kaleidoscopeEditor : null,
      onKaleidoscopeLedPick: pickKaleidoscopeLed,
      onKaleidoscopeSelectPoint: pointIndex => setKaleidoscopeEditor(current => ({
        ...current,
        mode: 'fine',
        selectedPointIndex: pointIndex,
        error: null,
      })),
      selectedWiringRunId: markerRun?.id || wiring.runs.find(run => run.type === 'strip' && run.source.stripId === selStripId)?.id || null,
      onSeamMove: (runId, event) => {
        if (!svgRef.current || wiring.locked) return;
        const point = svgPt(svgRef.current, event.clientX, event.clientY);
        updateWiring(draft => {
          const run = draft.runs.find(item => item.id === runId);
          if (!run || run.type !== 'strip' || run.verified || run.directionPolicy === 'fixed') throw new Error('Verified or fixed connector seams cannot move.');
          const strip = strips.find(item => item.id === run.source.stripId);
          const candidates = strip?.pixels?.slice(run.source.from, run.source.to + 1) || [];
          let nearest = 0;
          candidates.forEach((pixel, index) => {
            if (Math.hypot(point.x - pixel.x, point.y - pixel.y) < Math.hypot(point.x - candidates[nearest].x, point.y - candidates[nearest].y)) nearest = index;
          });
          run.seamLed = run.source.from + nearest;
        }, { changeKind: 'seam', runIds: [runId] });
      },
    },
    draw: { mode, drawMode, waypoints, ghostPt, ghostD },
    addStrip: addStrip.enabled ? {
      open: addStrip.open,
      shapeToolActive: addStrip.shapeToolActive,
      pointerToolActive: addStrip.pointerToolActive,
      snapMarker: addStrip.snapMarker,
      onPointerDownCapture: addStrip.onPointerDownCapture,
      onClickCapture: addStrip.onClickCapture,
      preview: addStrip.preview,
      readout: addStrip.readout,
      tray: (
        <AddStripTray tool={addStrip.tool} onTool={addStrip.selectTool}
                      density={addStrip.density} densities={addStrip.densities} onDensity={addStrip.setDensity}
                      pin={addStrip.pin} pinChoices={addStrip.pinChoices} onPin={addStrip.setPin}
                      onDone={addStrip.close}/>
      ),
    } : null,
    interaction: {
      isEditingGesture, isPanning, rubberBand, movingStripIds,
      dragOver, cursorSvgPt, zoom, hoveredSubPathId,
    },
    interactionHandlers: {
      handleSvgClick, handleSvgDblClick, handleSvgMouseMove, handleSvgMouseDown,
      handleSvgMouseUp, handleSvgMouseLeave, handleContextMenu, handleWheel,
      handleDragOver, handleDragLeave, handleDrop,
      startStripMove, chopStripAtEvent, toggleStripSel, selectStrip,
      togglePathSelection, setHoveredLayerId, setHoveredSubPathId,
      onFitBoard: resetView,
    },
  };

  const Icon = {
    details: <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12"/><circle cx="10.500" cy="4" r="1.500"/><circle cx="5.500" cy="8" r="1.500"/><circle cx="9" cy="12" r="1.500"/></svg>,
    specs: <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.500 1.500h6l3 3v10h-9zM9.500 1.500v3h3M5.500 8h5M5.500 10.500h5M5.500 13h3"/></svg>,
    save: <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.500 9.500h-2v5h9v-5h-2M8 1.500v8M5.500 7 8 9.500 10.500 7"/></svg>,
  };
  const SPECS_TIP = 'Specs: pin map, power, chipset, build sheet and card tests';
  const SAVE_TIP = 'Save to card: check the lights and install this project on the connected card';
  // On a phone the actions keep their words; on desktop they are icon buttons in the toolbar.
  const renderSideActions = iconOnly => (
    <>
        <button
          ref={specsButtonRef}
          type="button"
          className={`btn la-specs-trigger${iconOnly ? ' la-icon-btn' : ''}${specsOpen ? ' is-active' : ''}${specsAttention ? ' needs-attention' : ''}`}
          data-testid="layout-specs-trigger"
          aria-expanded={specsOpen}
          aria-controls="layout-specs-panel"
          aria-label={specsAttention ? 'Specs, attention needed' : 'Specs'}
          title={iconOnly
            ? (specsAttention ? `${SPECS_TIP}. A spec needs attention.` : SPECS_TIP)
            : (specsAttention ? 'Open wiring, hardware, and build specs. A spec needs attention.' : 'Open wiring, hardware, and build specs.')}
          onClick={() => { setShapesOpen(false); setSpecsOpen(open => !open); }}
        >
          {iconOnly ? Icon.specs : 'Specs'}
          {specsAttention && <span className="la-specs-attention" aria-hidden="true"/>}
        </button>
        <button
          type="button"
          className={`btn primary${iconOnly ? ' la-icon-btn' : ''}`}
          data-testid="layout-check-and-install"
          aria-describedby={showRefreshWarning ? 'layout-refresh-warning' : undefined}
          aria-label={iconOnly ? 'Save to card' : undefined}
          title={iconOnly ? SAVE_TIP : 'Check the lights and install this project on the connected card.'}
          data-tooltip={iconOnly ? SAVE_TIP : 'Check the lights and install this project on the connected card.'}
          onClick={() => openCardFlow('install-project', { startProjectInstall: true, installerSetup })}
        >
          {iconOnly ? Icon.save : 'Save to card'}
        </button>
        {!installerSetup && layoutChangeKind && (
          <details className="la-change-help" data-testid="layout-change-help">
            <summary
              aria-label="Installation info"
              title="Installation info"
              data-testid="layout-change-help-toggle"
            >
              <span aria-hidden="true">i</span>
            </summary>
            <div className="la-change-help-popover">
              <p className="la-change-kind" data-testid="layout-change-kind">
                {layoutChangeKind === 'hardware'
                  ? 'The card keeps the previous setup while you test the lights.'
                  : 'This is a length-only change — the card saves it and restarts on its own, no light test needed.'}
              </p>
            </div>
          </details>
        )}
    </>
  );

  const openDetails = () => { setSpecsOpen(false); setSideTab('details'); };
  // "Choose sides myself" on the canvas ends with the owner seeing the side
  // lists, which live in Symmetry options in Arrange. Owners only: the legacy
  // test lane keeps the inspector as its home. `openSymmetry` counts the
  // requests; the Arrange panel opens the box when it changes.
  const symmetryReveal = useSymmetryRevealRequest();
  const seenSymmetryReveal = useRef(symmetryReveal);
  const [openSymmetry, setOpenSymmetry] = useState(0);
  useEffect(() => {
    if (seenSymmetryReveal.current === symmetryReveal) return;
    seenSymmetryReveal.current = symmetryReveal;
    if (legacyDefault || !showLayers) return;
    if (layersMode !== 'arrange') chooseLayersMode('arrange');
    setOpenSymmetry(count => count + 1);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  // The tab row lives inside the Layers panel: Wiring is its first tab and the
  // arrangements follow. What stays out here is the way in while the panel is
  // not on screen (the older inspector, in the legacy test lane), the phone's
  // legacy Advanced button, and two hidden hooks specs use to navigate.
  const layersShown = showLayers && !specsOpen;
  const legacySwitch = layersAvailable && legacyDefault && !layersShown;
  const sideSwitch = layersAvailable && (legacySwitch ? (
    <div className="la-side-switch" role="group" aria-label="Side panel view">
      <button type="button" data-testid="mode-wiring" aria-pressed={false}
              title="Pins, wire order, direction and pixel counts" onClick={() => chooseLayersMode('wiring')}>
        Wiring
        {wiringLocked && <span className="lyr-mode-lock" role="img" aria-label="Locked" title="Wiring is locked">{LayersLockIcon}</span>}
      </button>
      <button type="button" data-testid="mode-arrange" aria-pressed={false}
              title="Layers, arrangements and patterns" onClick={() => chooseLayersMode('arrange')}>Arrange</button>
      {phone && <button type="button" data-testid="layout-tab-details" aria-pressed={detailsPressed}
              title="The full inspector" onClick={openDetails}>Advanced</button>}
      <button type="button" className="la-side-switch-hidden" data-testid="layout-tab-layers" tabIndex={-1} aria-hidden="true"
              onClick={() => chooseLayersMode(layersMode)}>Layers</button>
    </div>
  ) : (
    <>
      {phone && legacyDefault && (
        <div className="la-side-switch" role="group" aria-label="Side panel view">
          <button type="button" data-testid="layout-tab-details" aria-pressed={detailsPressed}
                  title="The full inspector" onClick={openDetails}>Advanced</button>
        </div>
      )}
      {/* Zero-height anchor. The hooks are a pixel in the corner, there for specs
          and scripts that only navigate; the tab row is what people use. */}
      <div className="la-mode-hooks">
        <button type="button" className="la-mode-hook" data-testid="mode-arrange" tabIndex={-1} aria-hidden="true"
                onClick={() => chooseLayersMode('arrange')}>Arrange</button>
        <button type="button" className="la-side-switch-hidden" data-testid="layout-tab-layers" tabIndex={-1} aria-hidden="true"
                onClick={() => chooseLayersMode(layersMode)}>Layers</button>
      </div>
    </>
  ));

  // The side panel's width, dragged from its left edge like an Illustrator dock.
  const [sideWidth, setSideWidth] = useState(() => {
    try { const v = Number(window.localStorage.getItem('lw_layout_side_w')); return v >= 280 && v <= 720 ? v : 0; } catch { return 0; }
  });
  const saveSideWidth = value => {
    setSideWidth(value);
    try { value ? window.localStorage.setItem('lw_layout_side_w', String(value)) : window.localStorage.removeItem('lw_layout_side_w'); } catch { /* Kept for this visit. */ }
  };
  const startSideResize = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const right = handle.parentElement.getBoundingClientRect().right;
    const limit = Math.max(280, Math.min(720, window.innerWidth - 360));
    handle.setPointerCapture?.(event.pointerId);
    let latest = 0;
    const move = e => { latest = Math.round(Math.max(280, Math.min(limit, right - e.clientX))); setSideWidth(latest); };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      if (latest) saveSideWidth(latest);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  return (
    <div className="screen">
      <div className={`la mode-${mode}${installerSetup ? ' installer-setup' : ''}${inspectorCollapsed ? ' inspector-collapsed' : ''}${specsOpen ? ' specs-open' : ''}`}
           style={!phone && sideWidth ? { '--la-side-w': `${sideWidth}px` } : undefined}>

        <input ref={fileRef} type="file" accept=".svg" hidden onChange={handleFile}/>

        <div className="toolbar la-workspace-toolbar" onKeyDown={event => {
          if (event.key !== 'Escape' || !previewToolsOpen) return;
          event.stopPropagation();
          setPreviewToolsOpen(false);
          previewTrigger.current?.focus();
        }}>
          <div className="tb-group la-create-tools" role="group" aria-label="Create layout">
            <button type="button" className="tb-btn solid" onClick={() => fileRef.current?.click()}
                    title={svgText || (!state.starterLayoutActive && strips.length) ? 'Import an SVG to replace this layout' : 'Import an SVG to map LED strips'}>
              Import SVG
            </button>
            {addStrip.enabled && (
              <button type="button" className={`tb-btn${addStrip.open ? ' active' : ''}`} data-testid="layout-add-strip"
                      aria-pressed={addStrip.open}
                      title="Add an LED strip: draw a path with the pen, or drag out a line, circle, square, rings, spiral or grid."
                      onClick={() => {
                        setSpecsOpen(false);
                        setShapesOpen(false);
                        if (state.starterLayoutActive) {
                          // An empty piece starts from the first-shape picker.
                          requestAnimationFrame(() => {
                            const picker = document.querySelector('[data-testid="layout-primitive-picker"]');
                            picker?.scrollIntoView({ block: 'nearest' });
                            picker?.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
                          });
                          return;
                        }
                        addStrip.toggle();
                      }}>
                Add strip
              </button>
            )}
            {!addStrip.enabled && <button type="button" className={`tb-btn${drawMode ? ' active' : ''}`}
                    aria-pressed={drawMode} title="Draw a new LED strip path on the artwork."
                    onClick={() => {
                      if (!drawMode && state.starterLayoutActive) state.clearStarterLayout();
                      setDrawMode(v => !v);
                      state.setWaypoints([]);
                      setWireOverlayMode('idle');
                      setGhostPt(null);
                      setShapesOpen(false);
                    }}>
              {drawMode ? 'Drawing…' : 'Draw'}
            </button>}
            {!addStrip.enabled && <button type="button" className="tb-btn" ref={shapesTrigger} data-testid="layout-add-strip"
                    title="Choose a shape for a new LED strip"
                    onClick={() => {
                      setSpecsOpen(false);
                      setInspectorCollapsed(false);
                      if (state.starterLayoutActive) {
                        setDrawMode(false);
                        state.setWaypoints([]);
                        setGhostPt(null);
                        requestAnimationFrame(() => {
                          const picker = document.querySelector('[data-testid="layout-primitive-picker"]');
                          picker?.scrollIntoView({ block: 'nearest' });
                          picker?.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
                        });
                      } else setShapesOpen(v => !v);
                    }}>
              Shapes
            </button>}
          </div>
          <div className="la-view-tools">
            <div className="tb-group" role="group" aria-label="Edit history">
              <button type="button" className="tb-btn icon" onClick={doUndo} disabled={layoutHistLen === 0}
                      aria-label="Undo" title={`Undo (⌘Z) · ${layoutHistLen} step(s)`}>
                {TbIcon.undo}
              </button>
              <button type="button" className="tb-btn icon" onClick={doRedo} disabled={layoutFutLen === 0}
                      aria-label="Redo" title={`Redo (⌘⇧Z) · ${layoutFutLen} step(s)`}>
                {TbIcon.redo}
              </button>
            </div>
            <div className="la-zoom" role="group" aria-label="View">
              <button type="button" onClick={() => zoomByFactor(1 / 1.25)} aria-label="Zoom out" title="Zoom out (-)">−</button>
              <span className="zv" aria-label={`Zoom ${Math.round(zoom * 100)}%`} data-testid="layout-zoom-percentage">
                {Math.round(zoom * 100)}%
              </span>
              <button type="button" onClick={() => zoomByFactor(1.25)} aria-label="Zoom in" title="Zoom in (+)">+</button>
              <button type="button" className="la-toolbar-fit" onClick={resetView} aria-label="Fit all" title="Fit all (F, Cmd/Ctrl+0)">
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 3H3v4M13 3h4v4M17 13v4h-4M7 17H3v-4"/></svg>
              </button>
            </div>
          </div>
          <button type="button" className={`tb-btn la-preview-trigger${previewPlaying || previewToolsOpen ? ' active' : ''}`} ref={previewTrigger}
                  aria-expanded={previewToolsOpen} aria-controls="layout-preview-tools"
                  onClick={() => {
                    setPreviewToolsOpen(v => !v);
                  }}>
            Preview
          </button>
          {previewToolsOpen && <div className="la-preview-backdrop" aria-hidden="true"
            onClick={() => setPreviewToolsOpen(false)}/>}
          <div className={`la-preview-tools${previewToolsOpen ? ' is-open' : ''}`} id="layout-preview-tools"
               role="group" aria-label="Preview controls">
            <button type="button"
                    className={`tb-btn la-preview-play${previewPlaying ? ' active' : ''}`}
                    data-testid="layout-preview-play"
                    aria-pressed={previewPlaying}
                    onClick={togglePreviewPlaying}
                    title={previewPlaying ? 'Hold the pattern on this frame' : 'Play the pattern on the artwork'}>
              {previewPlaying ? 'Pause' : 'Play'}
            </button>
            <button className={`tb-btn${showLight ? ' active' : ''}`}
                    aria-pressed={showLight}
                    onClick={toggleShowLight}
                    title="Turn the light preview on or off">
              {TbIcon.bulb}Light
            </button>
            <button className={`tb-btn${showLeds ? ' active' : ''}`} onClick={() => setShowLeds(v => !v)}
                    aria-pressed={showLeds} title="Toggle LED dots">
              {TbIcon.grid}LEDs
            </button>
            <span className="la-live-slot" data-live-slot ref={setLiveSlot}/>
          </div>
          {saveInToolbar && <WireHoverDescription className="la-toolbar-end la-install-actions">
            {legacyDefault && <button type="button" className="btn la-icon-btn" data-testid="layout-tab-details" aria-pressed={detailsPressed}
                    aria-label="Advanced" title="Advanced: drawing settings, artwork layers, divide, first light, reflection points, symmetry and placed looks"
                    onClick={openDetails}>{Icon.details}</button>}
            {renderSideActions(true)}
          </WireHoverDescription>}
          {saveInToolbar && refreshWarning}
        </div>

        {/* ── Canvas (SVG stage + overlays) ─────────────────────────── */}
        <LayoutCanvas {...canvasProps}/>

      {/* ── Right panel (mockup .side) ─────────────────────────────── */}
      <aside className={`side${inspectorCollapsed ? ' is-collapsed' : ''}`}>
        {!phone && <div className="la-side-resize" data-testid="layout-side-resize" role="separator" aria-orientation="vertical"
             aria-label="Resize the side panel" title="Drag to resize. Double-click to reset."
             onPointerDown={startSideResize} onDoubleClick={() => saveSideWidth(0)}/>}
        {!phone && sideSwitch}
        {!phone && layersAvailable && detailsPressed && (
          <div className="pnl-bar la-details-bar" data-testid="layout-details-bar">
            <span className="pnl-title">{legacyDefault ? 'Advanced' : detailsFlow}</span>
            {(legacyDefault || canLeaveFlow) && <button type="button" className="la-details-back" data-testid="layout-details-back"
                    title={`Go back to ${layersMode === 'wiring' ? 'Wiring' : 'Arrange'}`}
                    onClick={() => { if (!legacyDefault) leaveDetailsFlow(); chooseLayersMode(layersMode); }}>{advancedBackLabel(layersMode)}</button>}
          </div>
        )}
        <WireHoverDescription className={`la-mode-nav${installerSetup ? ' la-installer-nav' : ''}${saveInToolbar ? ' la-nav-empty' : ''}`}>
          {installerSetup && <div className="la-installer-title" data-testid="layout-installer-guide">
            <span className="la-installer-chip-text"><InstallerSetupProgress step={showInstallerSheet ? 'done' : 'strips'} compact /></span>
            <a className="la-installer-count-link" href={`#${STRIP_DISCOVERY_ROUTE}&installer=1`}>Count LEDs</a>
            <button type="button" className="la-installer-dismiss" data-testid="layout-installer-dismiss"
                    aria-label="Close setup guide" title="Close setup guide" onClick={endInstallerGuide}>
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none"/></svg>
            </button>
          </div>}
          <button
            type="button"
            className="la-sheet-handle"
            data-testid="layout-sheet-handle"
            aria-label={installerSetup
              ? (inspectorCollapsed ? 'Show strip list' : 'Hide strip list')
              : (inspectorCollapsed ? 'Expand inspector' : 'Collapse inspector')}
            aria-controls="layout-inspector-content"
            aria-expanded={!inspectorCollapsed}
            onClick={() => setInspectorCollapsed(collapsed => !collapsed)}>
            {installerSetup
              ? <InstallerSetupProgress step={showInstallerSheet ? 'done' : 'strips'} compact />
              : <><span aria-hidden="true"/><strong>Inspector</strong></>}
          </button>
          {!saveInToolbar && <div className="la-install-actions">
            {renderSideActions(false)}
          </div>}
          {showInstallerSheet && <div className="la-installer-complete">
            <InstallerWiringSheetButton openOnMount />
            <a className="btn" href="#screen=pattern">Open patterns</a>
          </div>}
          {!saveInToolbar && refreshWarning}
        </WireHoverDescription>
        {phone && sideSwitch}
        <div className="la-mode-content is-draw" id="layout-inspector-content">
          {showLayers && !specsOpen && <LayersPanel state={state} actionsRef={wiringActionsRef} liveFrameRef={liveFrameRef} liveSlot={liveSlot} livePhone={phone} onGuideStrip={setGuideStripId} onCutPreview={setCutPreview}
                                                 onPatternDrop={setPatternDrop} onPatternLanded={setPatternLanded}
                                                 mode={layersMode} wiringLocked={wiringLocked}
                                                 onMode={chooseLayersMode}
                                                 onLockWiring={() => changeLayersMode(layersMode, true)}
                                                 onUnlockWiring={() => changeLayersMode(layersMode, false)}
                                                 symmetryRequest={openSymmetry}/>}
          <div className={`la-inspector-main${shapesOpen && !state.starterLayoutActive ? ' is-choosing-shape' : ''}`} hidden={specsOpen || showLayers}>
            <DrawModePanel state={state}
                         installerSetup={installerSetup}
                         legacyInspector={legacyDefault}
                         selectionInPanel={selectionInPanel}
                         addChooserOpen={shapesOpen}
                         setAddChooserOpen={setShapesOpen}
                         onCloseShapes={closeShapes}
                         wiringActionsRef={wiringActionsRef}
                         onChangePattern={changeSectionPattern}
                         cardHost={cardHost}
                         firstLedPicker={firstLedPicker}
                         firstLedError={firstLedError}
                         onBeginFirstLedPicker={beginFirstLedPicker}
                         onCancelFirstLedPicker={cancelFirstLedPicker}
                         kaleidoscopeEditor={kaleidoscopeEditor}
                         onToggleKaleidoscope={openKaleidoscope}
                         onCloseKaleidoscope={() => setKaleidoscopeEditor(null)}
                         onChangeKaleidoscopeCount={changeKaleidoscopeCount}
                         onRemoveKaleidoscopePoint={removeKaleidoscopePoint}
                         onClearReflection={clearReflection}
                         onNudgeKaleidoscopeSet={nudgeKaleidoscopeSet}
                         onPickKaleidoscopeStart={stripId => setKaleidoscopeEditor(current => ({ ...current, stripId, mode: 'pick', error: null }))}
                         onSelectKaleidoscopePoint={(stripId, pointIndex) => setKaleidoscopeEditor({ stripId, mode: 'fine', selectedPointIndex: pointIndex, error: null })}
                         onNudgeKaleidoscopePoint={(stripId, pointIndex, delta) => {
                           const strip = strips.find(item => item.id === stripId);
                           const led = reflectionEditorPoints(strip)[pointIndex];
                           if (Number.isInteger(led)) moveKaleidoscopePoint(stripId, pointIndex, led + delta);
                         }}
                         kaleidoscopeCalibration={kaleidoscopeCalibration}
                         onConnectCard={onConnectCard}
                         onOpenConnectionCenter={onOpenConnectionCenter}
                           onStarterPreviewChange={setStarterPreview}/>
          </div>
          <section
            ref={specsPanelRef}
            className="la-specs-panel"
            id="layout-specs-panel"
            data-testid="layout-specs-panel"
            aria-label="Project specs"
            hidden={!specsOpen}
            onKeyDown={event => {
              if (event.key === 'Escape') closeSpecs();
            }}
          >
            <header className="la-specs-header">
              <button
                type="button"
                className="btn btn-ghost la-specs-back"
                aria-label="Back to inspector"
                onClick={closeSpecs}
              >← Back</button>
              <strong>Specs</strong>
            </header>
            <div className="la-specs-body">
              <SelectedStripSpecs
                sectionFamilies={state.sectionFamilies}
                strip={selectedSpecsStrip}
                wiring={wiring}
                ledType={selectedSpecsLedType}
              />
              <WirePlanTools
                state={state}
                connected={connected}
                cardHost={cardHost}
                openOnEntry={specsDeepLink}
                onAttentionChange={setSpecsAttention}
              />
              {/* The sheet reads from the compiled wire order produced by the
                  wiring controls above it. */}
              <WireBuildSheet state={state}/>
            </div>
          </section>
        </div>
      </aside>
      </div>{/* .la */}
    </div>
  );
}
