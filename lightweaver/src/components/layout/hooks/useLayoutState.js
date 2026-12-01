import { nextStripNames } from '../../../lib/stripLabels.js';
import { useState, useRef, useMemo, useEffect } from 'react';
import { samplePath as libSamplePath } from '../../../lib/mapper.js';
import { useProject } from '../../../state/ProjectContext.jsx';
import { starterStripDefinition, DEFAULT_STARTER_PIXEL_COUNT } from '../../../lib/layoutPrimitives.js';
import { planStarterShapes, distributeLedCounts } from '../../../lib/primitiveStarters.js';
import { visibleRectFromView } from '../../../lib/primitiveFit.js';
import {
  STRIP_COLORS,
  stripSourceKey,
  sampleStripPixels,
  clampLedCount,
} from '../../../lib/layoutGeometry.js';
import { scaleStripGeometry } from '../../../lib/stripScale.js';
import { orderedStripIdsFromChain } from '../../../lib/patchBoard.js';
import { isClosedPathData } from '../../../lib/pathClosure.js';

import { useLayoutSize } from './useLayoutSize.js';
import { useLayoutStrips } from './useLayoutStrips.js';
import { useLayoutArtwork } from './useLayoutArtwork.js';
import { useLayoutWire } from './useLayoutWire.js';
import { useLayoutCanvasInteraction } from './useLayoutCanvasInteraction.js';
import { useLayoutImport } from './useLayoutImport.js';
import { useWiringCard } from '../modes/useWiringCard.js';
import { createGpioColors } from '../shared/gpioColors.js';

// Stable empty stand-ins so the derived selection views keep referential
// identity across renders when the selection is a different kind.
const NO_IDS = [];
const NO_ENTRIES = [];

// One flat bundle of all Layout screen state + behaviour. LayoutScreen consumes
// this and renders JSX only. This composer calls useProject() once, owns the
// shared refs/helpers, instantiates the concern hooks in a stable order, wires
// their cross-dependencies through explicit parameters, and returns everything
// the JSX tree reads.
export function useLayoutState() {
  const project = useProject();

  const {
    strips,             setStrips,
    viewBox,            setViewBox,
    svgText,            setSvgText,
    hidden,             setHidden,
    layoutLayers:       layers,
    setLayoutLayers:    setLayers,
    layoutDensity:      density,
    setLayoutDensity:   setDensity,
    layoutPxPerMm:      pxPerMm,
    setLayoutPxPerMm:   setPxPerMm,
    layoutEditCounts:   editCounts,
    setLayoutEditCounts: setEditCounts,
    layoutStripCountOverrides:    stripCountOverrides,
    setLayoutStripCountOverrides: setStripCountOverrides,
    layoutStripDensities:         stripDensities,
    setLayoutStripDensities:      setStripDensities,
    layoutLayerGroups:  layerGroups,
    setLayoutLayerGroups: setLayerGroups,
    sectionFamilies,
    setSectionFamilies,
    layoutLayerOrder:   layerOrder,
    setLayoutLayerOrder: setLayerOrder,
    projectRevision,
    patchBoard,
    setPatchBoard,
    updatePatchBoard,
    pushLayoutHistory,
    undoLayout,
    redoLayout,
    layoutHistLen,
    layoutFutLen,
    selection,
    selectStrip,
    selectStrips,
    toggleStripSel,
    selectLayer,
    selectPaths,
    togglePathSel,
    clearLayoutSelection,
    renameLayoutSelection,
    activePatternId,
    palette,
    masterSpeed,
    masterBrightness,
    masterSaturation,
    masterHueShift,
    gammaEnabled,
    gammaValue,
    patternParams,
    bpm,
    symSettings,
    usbLedConnected,
    usbLedStatus,
    wiring,
    projectWarnings,
    updateStripKaleidoscope,
    starterPending,
    replaceLayoutGeometry,
    mapArtworkStrips,
    standaloneController,
    updateWiring,
  } = project;

  const usbLedMaxPixels = usbLedStatus?.maxPixels || 300;
  const wiringCard = useWiringCard();

  // Per-strip detail expander (ephemeral view state — stays local to the screen)
  const [expandedStrips, setExpandedStrips] = useState({});
  const [kaleidoscopeResetNotices, setKaleidoscopeResetNotices] = useState({});

  // ── Shared refs ────────────────────────────────────────────────────────────
  const svgRef      = useRef(null);
  const artworkRef  = useRef(null);
  const vpRef       = useRef(null);
  const stripListRef = useRef(null);
  const stripsRef   = useRef([]);
  const pxPerMmRef  = useRef(3.7795);
  // The rectangle the canvas shows right now (artwork units). Written each
  // render from the canvas view; new shapes are sized from it.
  const visibleRectRef = useRef(null);
  const colorIdxRef = useRef(0);
  const nextColor   = () => STRIP_COLORS[colorIdxRef.current++ % STRIP_COLORS.length];

  // Keep the drag/geometry refs in sync with the reducer-owned state (these are
  // read synchronously inside pointer handlers, so they must not lag a render).
  useEffect(() => { stripsRef.current = strips; }, [strips]);
  useEffect(() => { pxPerMmRef.current = pxPerMm; }, [pxPerMm]);

  // ── Selection: derived views over the reducer's single selection object ────
  const selectedStripIds = selection.kind === 'strip' ? selection.ids : NO_IDS;
  const selStripId = selection.kind === 'strip' && selection.ids.length === 1 ? selection.ids[0] : null;
  const pathSel = selection.kind === 'path' ? selection.entries : NO_ENTRIES;
  const pathSelName = selection.kind === 'path' ? selection.name : '';
  const stripSelectionName = selection.kind === 'strip' ? selection.name : '';
  const selectedStrip = selStripId ? strips.find(s => s.id === selStripId) : null;
  const selLayerId = selection.kind === 'layer'
    ? (selection.ids[0] ?? null)
    : (selectedStrip ? stripSourceKey(selectedStrip) : null);

  // Prune the strip selection when selected strips disappear through any
  // mutation path (strip/layer/path deletes, loads).
  useEffect(() => {
    if (selection.kind !== 'strip') return;
    const missing = selection.ids.filter(id => !strips.some(s => s.id === id));
    missing.forEach(id => toggleStripSel(id));
  }, [strips, selection, toggleStripSel]);

  // ── Wire order comes from the patch-board chain ────────────────────────────
  const orderedStrips = useMemo(() => {
    const byId = new Map(strips.map(s => [s.id, s]));
    return orderedStripIdsFromChain(patchBoard, strips).map(id => byId.get(id)).filter(Boolean);
  }, [patchBoard, strips]);

  // ── Shared entity helpers ──────────────────────────────────────────────────
  const rebuildStrip = (stripData) => ({
    ...stripData,
    closed: isClosedPathData(stripData.pathData, stripData.closed ?? stripData.isClosed),
    pixels: sampleStripPixels(stripData.pathData, stripData.pixelCount, stripData.reversed, stripData.x || 0, stripData.y || 0),
  });

  const makeStrip = (layer, count, id, namePool = strips) => {
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('d', layer.pathData);
    const pixels = libSamplePath(pathEl, count);
    const artworkName = layer.name?.trim();
    const name = artworkName && !namePool.some(strip => strip.id !== id && strip.name === artworkName)
      ? artworkName
      : nextStripNames(namePool, 1, id).at(-1);
    return {
      id, name,
      sourceLayerId: layer.layerId, sourcePathId: null,
      calibratedFromArtwork: true,
      pathData: layer.pathData, svgLength: layer.svgLength, pixelCount: count,
      closed: isClosedPathData(layer.pathData, layer.closed ?? layer.isClosed),
      pixels, color: layer._color,
      x: 0, y: 0,
      emit: layer._emit || 'dir', angle: layer._angle || 0,
      reversed: false,
      speed: 1.0,
      brightness: 1.0,
      hueShift: 0,
      patternId: null,
    };
  };

  const scrollToStrip = (id) => {
    requestAnimationFrame(() => {
      const el = stripListRef.current?.querySelector(`[data-strip-id="${id}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };

  const stripGroupMember = (s) => ({
    type: 'strip',
    stripId: s.id,
    pathId: stripSourceKey(s),
    layerId: stripSourceKey(s),
    pathData: s.pathData,
    name: s.name,
    svgLength: s.svgLength || 0,
    pixelCount: s.pixelCount,
    color: s.color,
  });

  // Undo/redo aliases (single snapshot stack in ProjectContext).
  const doUndo = undoLayout;
  const doRedo = redoLayout;

  // ── Derived layout entities the JSX + hooks read ───────────────────────────
  const selLayer = layers.find(l => l.layerId === selLayerId) ?? null;
  const existingStrip = selLayer ? strips.find(s => stripSourceKey(s) === selLayer.layerId) : null;

  const totalLeds = strips.reduce((n, s) => n + s.pixelCount, 0);
  const starterLayoutActive = starterPending && !svgText && layers.length === 0 && !wiring.locked;
  const selectedStrips = useMemo(() => {
    const selected = new Set(selectedStripIds);
    return orderedStrips.filter(s => selected.has(s.id));
  }, [orderedStrips, selectedStripIds]);

  const gpioColors = useMemo(() => createGpioColors(wiring, orderedStrips), [wiring, orderedStrips]);

  // ── Shared bundle passed to every concern hook ─────────────────────────────
  const ctx = {
    // reducer-owned state + dispatchers
    strips, setStrips,
    viewBox, setViewBox,
    svgText, setSvgText, starterLayoutActive,
    hidden, setHidden,
    layers, setLayers,
    density, setDensity,
    pxPerMm, setPxPerMm,
    editCounts, setEditCounts,
    stripCountOverrides, setStripCountOverrides,
    stripDensities, setStripDensities,
    layerGroups, setLayerGroups, sectionFamilies, setSectionFamilies,
    layerOrder, setLayerOrder,
    projectRevision,
    projectWarnings, updateStripKaleidoscope,
    kaleidoscopeResetNotices, setKaleidoscopeResetNotices,
    patchBoard, setPatchBoard, updatePatchBoard, wiring, updateWiring, wiringCard,
    standaloneController, mapArtworkStrips,
    pushLayoutHistory, undoLayout, redoLayout,
    selection,
    selectStrip, selectStrips, toggleStripSel, selectLayer,
    selectPaths, togglePathSel, clearLayoutSelection, renameLayoutSelection,
    // pattern state for the preview frame
    activePatternId, palette, bpm,
    masterSpeed, masterBrightness, masterSaturation, masterHueShift,
    gammaEnabled, gammaValue, patternParams, symSettings,
    // selection derived views
    selectedStripIds, selStripId, pathSel, pathSelName, stripSelectionName, selLayerId,
    selLayer, existingStrip,
    orderedStrips, gpioColors,
    // shared refs + helpers
    svgRef, artworkRef, vpRef, stripListRef, stripsRef, pxPerMmRef, visibleRectRef,
    colorIdxRef, nextColor, scrollToStrip, rebuildStrip, makeStrip, stripGroupMember,
    doUndo, doRedo,
  };

  // ── Concern hooks (stable call order) ──────────────────────────────────────
  const size = useLayoutSize(ctx);
  const stripsApi = useLayoutStrips(ctx);
  const artworkApi = useLayoutArtwork(ctx, { getLedCount: size.getLedCount });
  const wireApi = useLayoutWire(ctx);
  const canvas = useLayoutCanvasInteraction(ctx, { stripsApi, artworkApi, wireApi });
  const importApi = useLayoutImport(ctx, {
    resetView: canvas.resetView,
    setDrawMode: canvas.setDrawMode,
    setWaypoints: canvas.setWaypoints,
  });

  visibleRectRef.current = visibleRectFromView(viewBox, { zoom: canvas.zoom, panX: canvas.panX, panY: canvas.panY });

  const createStarterPrimitive = (type, requestedCount, requestedDensity, requestedLengthM) => {
    const count = clampLedCount(requestedCount ?? (totalLeds || DEFAULT_STARTER_PIXEL_COUNT));
    const reelDensity = Number.isFinite(Number(requestedDensity)) && Number(requestedDensity) > 0
      ? Number(requestedDensity)
      : density;
    const physicalLength = Number.isFinite(Number(requestedLengthM)) && Number(requestedLengthM) > 0
      ? Number(requestedLengthM)
      : count / reelDensity;
    // Sized to what the owner is looking at. When the physical length is longer
    // than the view allows, the piece's scale (pixels per mm) follows the shape,
    // so each strip still holds exactly the LEDs and density that were chosen.
    let plan = planStarterShapes({
      type,
      visible: visibleRectRef.current,
      lengthM: physicalLength,
      pxPerMm,
    });
    if (plan.viewLimited && plan.totalLength > 0) {
      // The piece takes a round scale near the fitted one, and the shape is then
      // drawn at exactly its physical length on that scale, as every other strip is.
      const fitted = plan.totalLength / (physicalLength * 1000);
      // Never so small a scale that one LED of this reel is shorter than the
      // shortest strip the editor can draw (20 units): a strip must still be
      // able to go down to a single LED. A longer strip then fits the view by
      // zooming out, not by shrinking the piece.
      const floor = Math.ceil((20 * reelDensity / 1000) * 1e4) / 1e4;
      const scale = Math.max(Math.round(fitted * 1e4) / 1e4 || fitted, floor);
      plan = planStarterShapes({ type, visible: visibleRectRef.current, lengthM: physicalLength, pxPerMm: scale, trueSize: true });
      setPxPerMm(scale);
    }
    const counts = distributeLedCounts(count, plan.strips.map(planned => planned.svgLength));
    const made = plan.strips.map((planned, index) => rebuildStrip(starterStripDefinition(planned, {
      id: `strip-${index + 1}`,
      pixelCount: counts[index],
      color: nextColor(),
    })));
    // One replace, so a multi-strip starter is one undo step.
    replaceLayoutGeometry(made);
    if (plan.exceedsView) requestAnimationFrame(() => requestAnimationFrame(() => canvas.resetView()));
    setStripDensities(Object.fromEntries(made.map(strip => [strip.id, reelDensity])));
    selectStrip(made[0].id);
    setExpandedStrips(current => ({ ...current, [made[0].id]: true }));
  };

  const clearStarterLayout = () => {
    replaceLayoutGeometry([]);
    clearLayoutSelection();
  };

  // ── Flat bundle ────────────────────────────────────────────────────────────
  return {
    // context passthroughs the JSX reads directly
    strips, layers, hidden, setHidden,
    viewBox, svgText, density, pxPerMm,
    editCounts, setEditCounts, layerGroups, sectionFamilies, layerOrder, setLayers,
    patchBoard, wiringCard,
    selectStrip, selectStrips, selectLayer, selectPaths, toggleStripSel,
    clearLayoutSelection, renameLayoutSelection,
    layoutHistLen, layoutFutLen, pushLayoutHistory,
    usbLedConnected,
    projectWarnings, updateStripKaleidoscope,
    kaleidoscopeResetNotices, setKaleidoscopeResetNotices,

    // composer-level derived + shared
    doUndo, doRedo,
    selLayer, existingStrip,
    selStripId, selLayerId, selectedStripIds,
    pathSel, pathSelName, stripSelectionName,
    orderedStrips, selectedStrips, gpioColors,
    totalLeds, starterLayoutActive, usbLedMaxPixels,
    createStarterPrimitive, clearStarterLayout,
    expandedStrips, setExpandedStrips,
    svgRef, artworkRef, vpRef, stripListRef,

    // concern hooks
    ...size,
    ...stripsApi,
    // Adding a shape at true size can spill past the view: Fit all then, so the
    // view changes and the strip's count, density and length stay as entered.
    // `placed` (optional, the Add strip tool): shapes already sized and placed.
    addPrimitiveStrip: (type, count, perMetre, lengthM, placed) =>
      stripsApi.addPrimitiveStrip(type, count, perMetre, lengthM, canvas.resetView, placed),
    ...artworkApi,
    ...wireApi,
    ...canvas,
    ...importApi,
  };
}
