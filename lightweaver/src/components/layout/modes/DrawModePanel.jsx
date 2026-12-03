import {
  EyeIcon,
  EyeOffIcon,
  ChevronRightIcon,
  ChevronDownIcon,
  DragHandleIcon,
  GroupIcon,
  TbIcon,
  InlineRename,
} from '../shared/InspectorPrimitives.jsx';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useProject } from '../../../state/ProjectContext.jsx';
import { deriveCardAccess } from '../../../lib/cardAccess.js';
import { getCardLinkState } from '../../../lib/cardLink.js';
import { cardConnectionOptionsFor } from '../../../lib/cardConnection.js';
import { decideLiveControlProjectAuthority, pushLivePreviewToCard } from '../../../lib/cardLiveControl.js';
import { MAX_SPLIT_SECTIONS, applyStripSplitCount, planSectionsAtRunBoundaries, planStripSplitCounts, planStripSplitFromCounts } from '../../../lib/stripSplit.js';
import {
  DENSITY_OPTIONS,
  stripSourceKey,
  clampLedCount,
  svgPathLength,
  parsedVb,
} from '../../../lib/layoutGeometry.js';
import {
  moveStripToSide,
  reorderSide,
  setSymmetryFold,
  setSymmetryOrientation,
  SYMMETRY_FOLDS,
  sideFlipped,
  validateSymmetry,
} from '../../../lib/pieceSymmetry.js';
import { suggestBestFold, suggestSymmetry } from '../../../lib/symmetrySuggest.js';
import { publishSymmetryReadout, setMirrorEchoFocus, setSymmetryFocus, useSymmetryRevealRequest } from '../canvas/mirrorEcho.js';
import { sideTint } from '../shared/sideTints.js';
import { schematicStripColor } from '../shared/gpioColors.js';
import { STARTER_PRIMITIVES } from '../../../lib/layoutPrimitives.js';
import {
  LED_COUNT_MAX,
} from '../../../lib/controlScale.js';
import { PrimitiveStarter } from './PrimitiveStarter.jsx';
import { runSeparationMappingIssue, separationChangesPatternRanges } from '../hooks/layoutRunSeparation.js';
import {
  countedStripLengthPx,
  isUncountedHeadroomCount,
  starterLedCountFromProject,
} from '../../../lib/discoveryCommit.js';
import { CARD_HARDWARE_CAPABILITIES } from '../../../lib/cardRuntimeContract.js';
import { groupOutputPins, moveStripRunsInOutputOrder, stripMoveTarget } from '../../../lib/wiringModel.js';
import { normalizeCardLedType } from '../../../lib/cardHardwareContract.js';
import { DEFAULT_STANDALONE_LED } from '../../../lib/standaloneController.js';
import { activeBoardGpios, assignWiringRunsToPin } from '../../../lib/gpioAssignments.js';
import { createDefaultKaleidoscope } from '../../../lib/kaleidoscope.js';
import { reflectionEditorPoints } from '../../../lib/reflectionEdit.js';
import { connectedFamilyForStrip, familyGeometryStatus } from '../../../lib/connectedSections.js';
import { connectedPartDisplayName, displayStripName } from '../../../lib/stripLabels.js';
import { applyLookToPatchBoard } from '../../../lib/sectionLookModel.js';
import { buildPatternPreviewSegments, resolvePreviewPatternId } from '../../../lib/patternPiecePreview.js';
import { REAL_PATTERNS } from '../../../v3/v3-data.js';
import { I as StudioIcons } from '../../../v3/lw-shared.jsx';
import { LayoutPatternGallery } from '../LayoutPatternGallery.jsx';
import { StripCountControl } from '../StripCountControl.jsx';
import { describeCardPinPlace, formatGpio } from '../../../lib/cardPinout.js';
import { STRIP_DISCOVERY_ROUTE } from '../../../lib/cardAction.js';
import { svgLayerStripId } from '../../../lib/svgLayerWiring.js';
import '../../../styles/lw-draw.css';
import '../divide-strip.css';
import '../symmetry-by-eye.css';
import { PlacedLookControl } from './PlacedLookControl.jsx';
import { LookDesignerControl } from './LookDesignerControl.jsx';
import { PinTestButton } from './PinTestButton.jsx';

// Metres formatter for the physical readouts: 2 decimals under 10 m, 1 above.
function startedFromDragHandle(e) {
  return !!e.target?.closest?.('[data-drag-handle="true"]');
}

function formatMetersValue(meters) {
  return meters >= 10 ? meters.toFixed(1) : meters.toFixed(2);
}

// Convert a strip's on-canvas path length to metres at the current scale.
function stripMeters(svgLength, pxPerMm) {
  const scale = Number.isFinite(pxPerMm) && pxPerMm > 0 ? pxPerMm : 3.7795;
  return svgLength / scale / 1000;
}

// Compact glyphs for the "+ Add strip" shape tiles (icon leads, small label
// under it). Stroke inherits the button's text color.
const shapeGlyph = (children) => (
  <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="none"
       stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);
const SHAPE_ICONS = {
  line: shapeGlyph(<line x1="2" y1="14" x2="14" y2="2"/>),
  circle: shapeGlyph(<circle cx="8" cy="8" r="6"/>),
  square: shapeGlyph(<rect x="2.5" y="2.5" width="11" height="11" rx="1"/>),
  rings: shapeGlyph(<><circle cx="8" cy="8" r="6.5"/><circle cx="8" cy="8" r="4.2"/><circle cx="8" cy="8" r="1.9"/></>),
  spiral: shapeGlyph(<path d="M8 8 m0 -1 a1 1 0 0 1 1 1 a2 2 0 0 1 -2 2 a3.2 3.2 0 0 1 -3.2 -3.2 a4.5 4.5 0 0 1 4.5 -4.5 a5.8 5.8 0 0 1 5.8 5.8"/>),
  grid: shapeGlyph(<path d="M2.5 3 H13.5 M13.5 6.3 H2.5 M2.5 9.7 H13.5 M13.5 13 H2.5"/>),
  free: shapeGlyph(<path d="M2 12 C 4.5 3, 8 14, 11 6 S 13.5 4.5, 14 4"/>),
  import: shapeGlyph(<>
    <path d="M3 2.5 h6.5 L13 6 v7.5 H3 Z"/>
    <path d="M9.5 2.5 V6 H13"/>
    <path d="M8 8 v3.5 M6.5 10 L8 11.5 L9.5 10"/>
  </>),
};

const PART_ACTION_ICONS = {
  direction: <svg viewBox="0 0 24 24"><path d="M3 12h15m-4-4 4 4-4 4"/><circle cx="21" cy="12" r="1" fill="currentColor"/></svg>,
  first: StudioIcons.toStart,
  split: StudioIcons.scissors,
  merge: <svg viewBox="0 0 24 24"><path d="M3 7h7l4 5h7M3 17h7l4-5"/></svg>,
  flip: StudioIcons.refresh,
  reflect: StudioIcons.mirror,
  duplicate: StudioIcons.copy,
  remove: StudioIcons.trash,
};
function PartActionIcon({ name }) {
  return <span className="la-part-action-icon" aria-hidden="true">{PART_ACTION_ICONS[name]}</span>;
}

// ── Draw-mode side panel ─────────────────────────────────────────────────────
function SelectedDataRoute({ stripId, compiledWiring, groupPin }) {
  if (!compiledWiring?.ok) {
    return <p className="la-data-route" data-testid="layout-selected-data-route">Data wiring needs review</p>;
  }
  const runs = compiledWiring.runs.filter(run => run.type === 'strip' && run.source?.stripId === stripId);
  return <div className="la-data-route" data-testid="layout-selected-data-route" role="group" aria-label="Selected strip data wiring">
    {runs.length === 0 && <span>No data run assigned</span>}
    {runs.map(run => {
      const output = compiledWiring.outputs.find(item => item.id === run.outputId);
      if (!output) return null;
      const first = run.start - output.start + 1;
      const last = first + run.count - 1;
      return <div key={run.id}>
        {(runs.length !== 1 || output.pin !== groupPin) && <strong>GPIO {output.pin}</strong>}
        <span>LED{first === last ? '' : 's'} {first}{first === last ? '' : `–${last}`}</span>
        <span>{run.reversed ? 'Reverse data' : 'Forward data'}</span>
      </div>;
    })}
  </div>;
}

// Verbatim lift of LayoutScreen's Draw branch: error banner, draw-mode hint,
// pending-draw naming panel, artwork layers list, path-selection panel, layer
// inspector, LED strips list, the "Advanced" wire editor, and the empty state.
// Receives the full useLayoutState() bundle as a single `state` prop (the panel
// references nearly the entire bundle, so grouped props would be noise). No
// handler is renamed and no logic is restructured — this is a pure move.

// The pins a shipped card exposes come first; the other legal pins fold under
// "More pins" so the common choice is one tap and the long list stays legal.
export function GpioOptions({ choices = [] }) {
  const byPin = new Map(choices.map(choice => [choice.pin, choice]));
  const { connector, more } = groupOutputPins(choices.filter(choice => !choice.reason).map(choice => choice.pin));
  const unavailable = choices.filter(choice => choice.reason).map(choice => choice.pin);
  const option = pin => {
    const choice = byPin.get(pin);
    return <option key={pin} value={pin} disabled={Boolean(choice?.reason)}>
      {formatGpio(pin)}{(choice?.reason || choice?.note) && ` · ${choice.reason || choice.note}`}
    </option>;
  };
  return (
    <>
      {connector.map(option)}
      {more.length > 0 && <optgroup label="More pins">{more.map(option)}</optgroup>}
      {unavailable.length > 0 && <optgroup label="Unavailable">{unavailable.map(option)}</optgroup>}
    </>
  );
}

const FOLD_CHOICES = [0, ...SYMMETRY_FOLDS].map(fold => ({ fold, label: fold ? `${fold} sides` : 'None' }));

function symmetryNote(fold) {
  if (fold === 2) return 'Patterns can play the two sides as mirror images.';
  if (fold === 4) return 'Patterns can play all four sides alike.';
  return `Patterns can play all ${fold} sides alike.`;
}

// Symmetry heads the strip list. Choosing a number of sides places every
// strip with Studio's best guess; the list below then shows the sides, and the
// artwork shows side 1 copied onto the others so a wrong number is seen.
// `guess` is the most sides Studio thinks fit (0: none): a mark on that number.
export function SymmetryControl({ symmetry, problems, guess = 0, onChooseFold }) {
  const fold = symmetry?.fold || 0;
  return (
    <section className="la-symmetry" data-testid="layout-symmetry" aria-label="Symmetry">
      <span className="la-symmetry-k" id="layout-symmetry-label">Symmetry</span>
      <div className="la-symmetry-seg is-many" role="group" aria-labelledby="layout-symmetry-label">
        {FOLD_CHOICES.map(choice => (
          <button key={choice.fold} type="button" className={`btn${guess > 0 && choice.fold === guess ? ' is-guess' : ''}`}
                  aria-pressed={fold === choice.fold}
                  data-guess={guess > 0 && choice.fold === guess ? 'true' : undefined}
                  data-testid={`layout-symmetry-${choice.fold}`}
                  onClick={() => onChooseFold(choice.fold)}>{choice.label}</button>
        ))}
      </div>
      {fold > 0 && <p className="la-symmetry-note">{symmetryNote(fold)}</p>}
      {guess > 0 && guess !== fold && <p className="la-symmetry-note" data-testid="layout-symmetry-guess">
        <span className="la-symmetry-guess-mark" aria-hidden="true"/>Studio's guess from where the strips sit: {guess} sides.
      </p>}
      {problems.length > 0 && <ul className="la-symmetry-problems" role="alert" data-testid="layout-symmetry-problems">
        {problems.map(problem => <li key={`${problem.code}:${problem.sideId || ''}:${problem.stripId || ''}`}>{problem.message}</li>)}
      </ul>}
    </section>
  );
}

// "Left top, Left bottom" -> "Left top, then Left bottom".
function flowSentence(names) {
  if (names.length < 2) return '';
  return `The pattern flows through ${names.slice(0, -1).join(', ')}, then ${names[names.length - 1]}.`;
}

export function DrawModePanel({
  state,
  installerSetup = false,
  firstLedPicker,
  firstLedError,
  onBeginFirstLedPicker,
  onCancelFirstLedPicker,
  kaleidoscopeEditor,
  onToggleKaleidoscope,
  onCloseKaleidoscope,
  onChangeKaleidoscopeCount,
  onNudgeKaleidoscopeSet,
  onPickKaleidoscopeStart,
  onSelectKaleidoscopePoint,
  onNudgeKaleidoscopePoint,
  onRemoveKaleidoscopePoint,
  onClearReflection,
  kaleidoscopeCalibration,
  onConnectCard,
  onOpenConnectionCenter,
  onStarterPreviewChange,
  addChooserOpen,
  setAddChooserOpen,
  onCloseShapes,
  wiringActionsRef,
  onChangePattern,
  cardHost,
  // Owners no longer see the controls that Arrange and Wiring now carry (the
  // project LED total, Symmetry, the placed look) or Look designer. The older
  // browser specs run with this on until they move over.
  legacyInspector = true,
  // The Layers panel shows the selected artwork lines and the unmapped layer's
  // Make strip row, so the older blocks below stand down while it is showing.
  selectionInPanel = false,
}) {
  const {
    strips, layers, hidden, setHidden,
    svgText, pxPerMm, density, viewBox,
    editCounts, setEditCounts, layerGroups, layerOrder,
    selectStrip, selectLayer, selectPaths, toggleStripSel,
    clearLayoutSelection, renameLayoutSelection,
    selLayer, existingStrip,
    selStripId, selLayerId, selectedStripIds,
    pathSel, pathSelName, stripSelectionName,
    selectedStrips, gpioColors,
    totalLeds, starterLayoutActive, usbLedMaxPixels,
    stripListRef,
    // size
    getLedCount, stripDensity, setStripPhysical, setStripCount,
    setTotalLedCount, setStripCountAndCalibrate,
    // strips
    removeStrip, reverseStrip, renameStrip, duplicateStrip,
    divideStripIntoSections, separateExistingRuns, addConnectedSplit,
    mergeConnectedSection, correctConnectedSectionCount, setConnectedFamilyDensity, detachSectionFamily,
    addPrimitiveStrip, scaleStrip,
    addStripsToGroup, groupSelectedStrips, mergeSelectedStrips,
    usbLedConnected,
    // artwork
    expandedLayers, setExpandedLayers,
    layerDragging, setLayerDragging,
    layerDragOver, setLayerDragOver,
    stripGroupDragOver, setStripGroupDragOver,
    readDraggedStripIds, readDraggedPathEntries,
    createLayerGroupFromEntries, addPathsToGroup, togglePathSelection,
    addStrip, addSubPathStrip, addSelectedPathsAsStrips, addAllStrips, svgWiringIssue,
    renameLayer, renameSubPath, renameGroup,
    deleteLayer, createLayerGroup, deleteLayerGroup,
    toggleGroupExpanded, toggleGroupHidden, reorderLayerOrder, setLayerGroups,
    // canvas + preview
    setDrawMode, setWaypoints, setGhostPt, enableLightPreview,
    drawMode, waypoints,
    pendingDraw, pendingDrawName, setPendingDrawName,
    pendingDrawCount, setPendingDrawCount, pendingDrawNameRef,
    confirmDraw, cancelDraw, completeDraw, drawStats,
    setHoveredLayerId, setHoveredSubPathId,
    // import
    error, setError, fileRef,
    createStarterPrimitive, clearStarterLayout,
    kaleidoscopeResetNotices,
    projectWarnings, sectionFamilies, pushLayoutHistory, wiringCard, cancelSvgWire,
  } = state;
  const {
    wiring, updateWiring, compiledWiring, standaloneController, setStandaloneController,
    patchBoard, setPatchBoard, portRoles, sectionTargets, layoutHistoryError,
    projectId, projectLifecycle, layoutSymmetry, setLayoutSymmetry,
    setLayoutSymmetryOfferDismissed,
  } = useProject();

  // The card runs one chipset for every output, so this is a project-level
  // setting kept on standaloneController.led.type — the same field the card
  // runtime package forwards to /api/config.
  const ledType = normalizeCardLedType(standaloneController?.led?.type, DEFAULT_STANDALONE_LED.type);
  const setLedType = useCallback(nextType => {
    const type = normalizeCardLedType(nextType, DEFAULT_STANDALONE_LED.type);
    setStandaloneController(current => ({
      ...current,
      led: { ...(current?.led || {}), type },
    }));
  }, [setStandaloneController]);

  // "+ Add strip" shape chooser — icon tiles (Line / Circle / Square / Free
  // draw / Import vector) plus one LEDs input. The count is the strip the
  // user is physically adding, and the shape arrives sized to hold it at the
  // strip's fixed density. Ephemeral view state.
  // Which strip the Selected strip panel belongs to.
  //
  // Not `selStripId` directly: selection clears on gestures that are not a
  // choice — panning the canvas with space held, clicking empty artwork — and
  // binding the panel to it unmounted the whole panel mid-gesture, taking an
  // open Kaleidoscope editor with it. So the panel follows the last strip
  // actually chosen, and moves only when a different one is chosen.
  const [panelStripId, setPanelStripId] = useState(null);

  const shapeChooserRef = useRef(null);
  useEffect(() => {
    if (!addChooserOpen) return;
    shapeChooserRef.current?.scrollIntoView({ block: 'nearest' });
    shapeChooserRef.current?.querySelector('.lw-shape-tile')?.focus({ preventScroll: true });
  }, [addChooserOpen]);
  const [addLedCount, setAddLedCount] = useState(60);
  const [addDensity, setAddDensity] = useState(density);
  const [fineTuneOpenByStrip, setFineTuneOpenByStrip] = useState({});
  const kaleidoscopeTriggerRefs = useRef(new Map());
  const [addLengthM, setAddLengthM] = useState(1);
  useEffect(() => {
    if (selStripId || existingStrip?.id) setPanelStripId(selStripId || existingStrip.id);
  }, [selStripId, existingStrip?.id]);
  useEffect(() => {
    // A deleted strip cannot keep the panel; fall back to one that still exists.
    if (panelStripId && !strips.some(strip => strip.id === panelStripId)) {
      setPanelStripId(strips.length ? strips[strips.length - 1].id : null);
    }
  }, [strips, panelStripId]);
  const [addLengthDraft, setAddLengthDraft] = useState('1.00');
  const [addGpio, setAddGpio] = useState(16);
  const [pendingAddGpio, setPendingAddGpio] = useState(null);
  const [gpioError, setGpioError] = useState('');
  const pinEditor = useRef(null);
  const [pinEditStripId, setPinEditStripId] = useState('');
  useEffect(() => {
    if (pinEditStripId && panelStripId === pinEditStripId) {
      pinEditor.current?.focus();
      setPinEditStripId('');
    }
  }, [panelStripId, pinEditStripId]);
  const [totalLedDraft, setTotalLedDraft] = useState(String(totalLeds));
  const [totalLedError, setTotalLedError] = useState('');
  const [droppedStripIds, setDroppedStripIds] = useState([]);
  const [connectedError, setConnectedError] = useState('');
  const [patternPicker, setPatternPicker] = useState(null);
  const [patternCardStatus, setPatternCardStatus] = useState('');
  const patternIntent = useRef(0);
  useEffect(() => {
    patternIntent.current += 1;
    setPatternCardStatus('');
  }, [projectId, projectLifecycle?.generation]);
  const patternPreviewSegments = useMemo(() => patternPicker
    ? buildPatternPreviewSegments({
      previewPlaybackDirection: true,
      strips, patchBoard, wiring, compiledWiring,
      targets: sectionTargets.filter(target => target.id === patternPicker.targetId),
      resolvePatternId: resolvePreviewPatternId,
      paletteForPattern: patternId => REAL_PATTERNS.find(pattern => pattern.id === patternId)?.pal,
    })
    : [], [patternPicker, strips, patchBoard, wiring, compiledWiring, sectionTargets]);
  const patternTriggerRefs = useRef(new Map());
  const closePatternPicker = (restoreFocus = true) => {
    const targetId = patternPicker?.targetId;
    patternIntent.current += 1;
    setPatternCardStatus('');
    setPatternPicker(null);
    if (restoreFocus) window.requestAnimationFrame(() => patternTriggerRefs.current.get(targetId)?.focus());
  };
  const choosePattern = patternId => {
    const target = sectionTargets.find(item => item.id === patternPicker?.targetId);
    if (target && target.look?.patternId !== patternId) {
      pushLayoutHistory();
      setPatchBoard(applyLookToPatchBoard({ patchBoard, strips, targetId: target.id,
        look: { ...target.look, patternId } }));
    }
    if (!target) return;
    enableLightPreview();
    const intent = ++patternIntent.current;
    const link = getCardLinkState();
    if (deriveCardAccess(link).playback !== 'ready') {
      setPatternCardStatus('Saved in Studio. Connect a ready card to play this pattern live.');
      return;
    }
    const projectAuthority = decideLiveControlProjectAuthority({
      connected: true,
      studioProject: { projectId },
      cardStatus: link.readiness,
    });
    if (!projectAuthority.ok) {
      setPatternCardStatus(projectAuthority.message);
      return;
    }
    // The card verifies the exact paired identity and the installed zone's
    // ranges before this section-only command can reach an LED output.
    const look = { ...target.look, patternId, zone: target.zoneId || target.id, syncZones: false };
    const options = {
      ...cardConnectionOptionsFor(link, cardHost),
      expectedCardId: link.expectedCard?.id || link.card?.id || '',
      expectedZoneRanges: target.ranges || [],
      revision: intent,
      timeoutMs: 2200,
    };
    setPatternCardStatus('Playing on card…');
    void pushLivePreviewToCard(look, options).then(() => {
      if (patternIntent.current === intent) setPatternCardStatus('Playing on card');
    }).catch(error => {
      if (patternIntent.current === intent && error?.reason !== 'superseded') {
        setPatternCardStatus(error?.message || 'The card could not play this pattern.');
      }
    });
  };
  useEffect(() => {
    if (!patternPicker) return undefined;
    // Canvas strip selection lives in a sibling panel. Dismiss its picker on
    // the same pointer gesture so selecting even the current strip closes it.
    const onCanvasStripPointer = event => {
      if (event.target instanceof Element && event.target.closest(
        '[data-strip-path], [data-strip-interior], [data-testid^="strip-callout-"]')) {
        setPatternPicker(null);
      }
    };
    document.addEventListener('pointerdown', onCanvasStripPointer, true);
    return () => document.removeEventListener('pointerdown', onCanvasStripPointer, true);
  }, [patternPicker]);

  useEffect(() => setTotalLedDraft(String(totalLeds)), [totalLeds]);

  const changeTotalLedCount = value => {
    setTotalLedDraft(value);
    const result = setTotalLedCount(value);
    setTotalLedError(result.ok ? '' : result.error);
  };
  const reconciledHeadroomRef = useRef(false);

  useEffect(() => {
    if (reconciledHeadroomRef.current) return;
    const counted = (portRoles || []).filter(entry => (
      entry?.role === 'strip'
      && Number(entry.pixelCount) > 0
      && !isUncountedHeadroomCount(entry.pixelCount)
    ));
    if (!counted.length || !strips.length) return;
    const sketch = strips.some((strip, index) => {
      const count = Number(counted[index]?.pixelCount || counted[0].pixelCount);
      const expected = countedStripLengthPx(count, { density: stripDensity(strip.id), pxPerMm });
      if (!(expected > 0) || !(strip.svgLength > 0)) return false;
      const oldFixedLine = Math.abs(strip.svgLength - 480) < 1;
      const oldTwoPxPerLed = Math.abs(strip.svgLength - count * 2) < 1;
      return oldFixedLine || oldTwoPxPerLed || isUncountedHeadroomCount(strip.pixelCount);
    });
    if (!sketch && !strips.every(strip => isUncountedHeadroomCount(strip.pixelCount))) return;
    reconciledHeadroomRef.current = true;
    strips.forEach((strip, index) => {
      const count = Number(counted[index]?.pixelCount || counted[0].pixelCount);
      const dens = stripDensity(strip.id);
      if (dens > 0) setStripPhysical(strip.id, { lengthM: count / dens });
    });
  }, [strips, portRoles, stripDensity, setStripPhysical]);

  const setLinkedAddCount = rawValue => {
    const count = clampLedCount(rawValue);
    const nextLength = addDensity > 0 ? count / addDensity : addLengthM;
    setAddLedCount(count);
    setAddLengthM(nextLength);
    setAddLengthDraft(formatMetersValue(nextLength));
  };
  const setStripLedCount = (id, raw) => {
    const strip = strips.find(item => item.id === id);
    if (strip?.calibratedFromArtwork || strip?.sourceLayerId || strip?.sourcePathId) {
      const result = setStripCountAndCalibrate(id, Number(raw));
      setTotalLedError(result.ok ? '' : result.error);
      return;
    }
    const count = clampLedCount(raw);
    const dens = stripDensity(id);
    if (dens > 0) {
      setStripPhysical(id, { lengthM: count / dens });
      return;
    }
    setStripCount(id, count);
  };
  const setLinkedAddDensity = nextDensity => {
    const nextCount = clampLedCount(Math.round(addLengthM * nextDensity));
    setAddDensity(nextDensity);
    setAddLedCount(nextCount);
  };
  const scaleAddStrip = factor => {
    const nextLength = Math.max(0.001, addLengthM * factor);
    setAddLengthM(nextLength);
    setAddLedCount(clampLedCount(Math.round(nextLength * addDensity)));
    setAddLengthDraft(formatMetersValue(nextLength));
  };
  const commitAddLength = () => {
    const nextLength = Number(addLengthDraft);
    if (!Number.isFinite(nextLength) || nextLength <= 0) {
      setAddLengthDraft(formatMetersValue(addLengthM));
      return;
    }
    setAddLengthM(nextLength);
    setAddLedCount(clampLedCount(Math.round(nextLength * addDensity)));
    setAddLengthDraft(formatMetersValue(nextLength));
  };

  const pickAddShape = (key) => {
    setAddChooserOpen(false);
    if (key === 'import') {
      // Reuse the existing SVG import flow (same hidden input as Import SVG).
      fileRef.current?.click();
      return;
    }
    if (key === 'free') {
      // Same entry as the toolbar pencil / starter Free draw: arm draw mode
      // with a clean waypoint slate. Free draw ignores the count input — the
      // path is drawn first, then measured.
      setWaypoints([]);
      setGhostPt(null);
      setDrawMode(true);
      return;
    }
    const stripIds = addPrimitiveStrip(key, clampLedCount(addLedCount), addDensity, addLengthM);
    if (Number.isInteger(newStripPin)) setPendingAddGpio({ stripIds, pin: newStripPin });
  };

  const addShapeTiles = [
    ...STARTER_PRIMITIVES,
    { key: 'import', label: 'Import vector' },
  ];

  const stripById = useMemo(() => new Map(strips.map(strip => [strip.id, strip])), [strips]);
  const stripRuns = useMemo(() => new Map(
    wiring.runs
      .filter(run => run.type === 'strip' && stripById.has(run.source?.stripId))
      .map(run => [run.source.stripId, run]),
  ), [wiring.runs, stripById]);
  // Strips split into multiple runs (Advanced wiring) have no single run to
  // bind row controls to; their direction/seam edits stay in Advanced wiring.
  const splitStripIds = useMemo(() => {
    const counts = new Map();
    wiring.runs.forEach(run => {
      if (run.type !== 'strip' || !run.source?.stripId) return;
      counts.set(run.source.stripId, (counts.get(run.source.stripId) || 0) + 1);
    });
    return new Set([...counts.keys()].filter(id => counts.get(id) > 1));
  }, [wiring.runs]);
  const outputForStrip = stripId => wiring.outputs.find(output => output.runIds.includes(stripRuns.get(stripId)?.id)) || wiring.outputs[0];
  const svgLayerMembers = stripId => {
    const layerId = svgLayerStripId(stripById.get(stripId));
    if (!layerId || connectedFamilyForStrip(sectionFamilies, stripId)) return [stripId];
    const outputId = outputForStrip(stripId)?.id;
    return strips.filter(strip => svgLayerStripId(strip) === layerId && outputForStrip(strip.id)?.id === outputId)
      .map(strip => strip.id);
  };

  // The Draw list is the physical wiring overview. Each GPIO gets a compact
  // group and the rows inside it are the data order from the card outward.
  const { groups: gpioGroups } = gpioColors;
  const familyLeadIds = useMemo(() => {
    const leads = new Set();
    const seen = new Set();
    for (const group of gpioGroups) for (const strip of group.strips) {
      const family = connectedFamilyForStrip(sectionFamilies, strip.id);
      if (family && !seen.has(family.id)) { seen.add(family.id); leads.add(strip.id); }
    }
    return leads;
  }, [gpioGroups, sectionFamilies]);
  const sectionTargetsByStrip = useMemo(() => {
    const byStrip = new Map();
    for (const target of sectionTargets || []) {
      if (target.kind !== 'section') continue;
      const members = new Set(target.stripId ? [target.stripId] : []);
      // A grouped zone has one patch identity but may cover several geometry
      // strips. Resolve its actual compiled ranges, then let every member open
      // that same section in Patterns without inventing a second target.
      for (const range of target.ranges || []) {
        for (let index = range.start; index < range.start + range.count; index += 1) {
          const stripId = compiledWiring?.pixels?.[index]?.stripId;
          if (stripId) members.add(stripId);
        }
      }
      // "Both sides, mirrored": the strips of the copying sides answer to the
      // same pattern as side 1.
      for (const sideId of target.mirroredSides || []) {
        for (const stripId of layoutSymmetry?.sides?.find(side => side.id === sideId)?.stripIds || []) members.add(stripId);
      }
      for (const stripId of members) {
        const current = byStrip.get(stripId) || [];
        current.push({ ...target, sharedGeometryCount: members.size });
        byStrip.set(stripId, current);
      }
    }
    return byStrip;
  }, [sectionTargets, compiledWiring, layoutSymmetry]);
  const outputInventory = (output, fallbackCount) => {
    if (!compiledWiring?.ok) return `${fallbackCount} ${fallbackCount === 1 ? 'section' : 'sections'} · Wiring needs review`;
    const compiledOutput = compiledWiring.outputs.find(item => item.id === output.id);
    if (!compiledOutput) return 'Wiring needs review';
    const end = compiledOutput.start + compiledOutput.count;
    const sectionCount = compiledWiring.zones.filter(zone => (zone.ranges || []).some(range =>
      range.start < end && range.start + range.count > compiledOutput.start)).length;
    const ledCount = compiledWiring.runs.filter(run => run.outputId === output.id && run.type === 'strip')
      .reduce((sum, run) => sum + run.count, 0);
    return `${sectionCount} ${sectionCount === 1 ? 'section' : 'sections'} · ${ledCount} LEDs`;
  };
  const singleFamilyOutput = (groupedStrips, linkedStrips) => {
    if (linkedStrips.length || !groupedStrips.length) return false;
    const family = connectedFamilyForStrip(sectionFamilies, groupedStrips[0].id);
    return Boolean(family && groupedStrips.length === family.memberIds.length
      && groupedStrips.every(strip => family.memberIds.includes(strip.id)));
  };
  const physicalStripCount = strips.length - sectionFamilies.reduce(
    (sum, family) => sum + Math.max(0, family.memberIds.length - 1), 0);

  const makeRunForStrip = strip => ({
    id: `run-${strip.id}`,
    type: 'strip',
    source: { stripId: strip.id, from: 0, to: Math.max(0, strip.pixelCount - 1) },
    directionPolicy: 'flexible',
    physicalDirection: 'source-forward',
    seamLed: null,
    verified: false,
  });

  // Division is an occasional action; retain each strip's draft while the
  // disclosure is closed, but never carry an open editor into a new selection.
  const [divideOpen, setDivideOpen] = useState(false);
  const [divideError, setDivideError] = useState('');
  const [runSeparationError, setRunSeparationError] = useState('');
  const divideTriggerRef = useRef(null);
  const divideSelectionKey = JSON.stringify([selStripId, selLayerId, selectedStripIds]);
  useEffect(() => { setDivideOpen(false); setDivideError(''); }, [divideSelectionKey, panelStripId]);
  useEffect(() => setRunSeparationError(''), [divideSelectionKey, panelStripId]);

  // Symmetry sides. While the piece has sides the strip list groups by side,
  // in the order the pattern flows, instead of by data wire. Each row still
  // names its data wire, and wire order stays under More actions, so the two
  // orders never compete for the same drag.
  const symmetry = layoutSymmetry || null;
  const artworkCentre = useMemo(() => {
    if (!svgText || !viewBox) return null;
    const box = parsedVb(viewBox);
    return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  }, [svgText, viewBox]);
  const symmetryProblems = useMemo(() => {
    if (!symmetry) return [];
    const seen = new Set();
    return validateSymmetry(symmetry, strips, wiring).errors
      .filter(problem => !seen.has(problem.message) && seen.add(problem.message))
      .slice(0, 3);
  }, [symmetry, strips, wiring]);
  const commitSymmetry = next => {
    if (JSON.stringify(next ?? null) === JSON.stringify(symmetry)) return;
    pushLayoutHistory();
    setLayoutSymmetry(next);
  };
  // Why a strip cannot join a side, in the owner's words. Empty means it can.
  const sideBlockReason = strip => {
    if (reflectionEditorPoints(strip).length) return 'Remove reflection points first';
    if (splitStripIds.has(strip?.id)) return 'Join its wiring into one run first';
    return '';
  };
  const chooseSymmetryFold = fold => {
    if (!fold) {
      // Choosing None is an answer: the canvas stops offering sides.
      setLayoutSymmetryOfferDismissed?.(true);
      setSymmetryFocus(null);
      if (symmetry) commitSymmetry(null);
      return;
    }
    // Every choice, the current one included, shows the copies on the artwork.
    setSymmetryFocus({ centre: null });
    if (symmetry?.fold === fold) return;
    const suggestion = suggestSymmetry(strips.filter(strip => !sideBlockReason(strip)), fold, { centre: artworkCentre });
    commitSymmetry({ ...setSymmetryFold(symmetry, fold, strips, suggestion), orientation: suggestion.orientation });
  };
  // The most sides that fit, marked on its number. Worked out from the strips
  // alone when no artwork is loaded.
  const symmetryGuess = useMemo(() => {
    if (strips.length < 2) return 0;
    const eligible = strips.filter(strip => !reflectionEditorPoints(strip).length && !splitStripIds.has(strip?.id));
    return suggestBestFold(eligible, artworkCentre ? { centre: artworkCentre } : null);
  }, [strips, splitStripIds, artworkCentre]);
  // Every other side (2, and 4 on four sides) either mirrors side 1 or runs
  // the same way round; one Flip on any of them turns them over together.
  const flipSymmetry = () => {
    if (!symmetry) return;
    commitSymmetry(setSymmetryOrientation(symmetry, symmetry.orientation === 'mirror' ? 'same' : 'mirror'));
  };
  // Move strips into a side at `index` (the end when omitted), or on their
  // own when `sideId` is null. Several strips keep their order.
  const moveStripsToSide = (ids, sideId, index) => {
    if (!symmetry) return;
    let next = symmetry;
    let at = sideId && Number.isInteger(index) ? index : null;
    for (const id of ids) {
      if (at !== null) {
        const from = next.sides.find(side => side.id === sideId)?.stripIds.indexOf(id) ?? -1;
        if (from >= 0 && from < at) at -= 1;
      }
      next = moveStripToSide(next, id, sideId || null, at === null ? undefined : at);
      if (at !== null) at += 1;
    }
    commitSymmetry(next);
  };
  const stepStripInSide = (stripId, sideId, delta) => {
    const side = symmetry?.sides.find(item => item.id === sideId);
    const from = side ? side.stripIds.indexOf(stripId) : -1;
    const to = from + delta;
    if (from < 0 || to < 0 || to >= side.stripIds.length) return;
    const ids = side.stripIds.filter(id => id !== stripId);
    ids.splice(to, 0, stripId);
    commitSymmetry(reorderSide(symmetry, sideId, ids));
  };
  // The Symmetry options box in Arrange reads these and calls
  // wiringActionsRef.current.symmetry.choose, so one set of rules serves both.
  useEffect(() => { publishSymmetryReadout({ problems: symmetryProblems, guess: symmetryGuess }); }, [symmetryProblems, symmetryGuess]);
  const [sideDragActive, setSideDragActive] = useState(false);
  const symmetryRef = useRef(null);
  // "Choose sides myself" on the canvas asks for the sides to be shown.
  const revealRequest = useSymmetryRevealRequest();
  useEffect(() => {
    if (!revealRequest) return;
    window.requestAnimationFrame(() => {
      symmetryRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
      symmetryRef.current?.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
    });
  }, [revealRequest]);
  useEffect(() => () => setMirrorEchoFocus(null), []);
  // The groups the strip list shows: data wires, or sides then "On its own".
  const listGroups = useMemo(() => {
    if (!symmetry) return gpioGroups.map(group => ({ kind: 'wire', key: group.output.id, side: null, ...group }));
    const wireOrder = gpioGroups.flatMap(group => group.strips);
    const inSide = new Set(symmetry.sides.flatMap(side => side.stripIds));
    return [
      ...symmetry.sides.map((side, sideIndex) => ({
        kind: 'side', key: side.id, side, sideIndex,
        strips: side.stripIds.map(id => stripById.get(id)).filter(Boolean),
      })),
      { kind: 'own', key: 'on-its-own', side: null, strips: wireOrder.filter(strip => !inSide.has(strip.id)) },
    ];
  }, [symmetry, gpioGroups, stripById]);

  const [divideSections, setDivideSections] = useState({}); // stripId → editable string
  // stripId → the owner's own counts, once a field has been edited. Absent
  // means the even plan; a stored set that no longer adds up to the strip
  // (the LED count changed, or N changed) falls back to the plan.
  const [divideCounts, setDivideCounts] = useState({});
  const divideCountsFor = (strip, sections) => {
    const stored = divideCounts[strip?.id];
    const kept = stored && stored.length === sections ? planStripSplitFromCounts(strip?.pixelCount, stored) : null;
    return (kept || planStripSplitCounts(strip?.pixelCount, sections))?.counts || [];
  };
  const setDivideCount = (strip, sections, index, value) => {
    const next = applyStripSplitCount(divideCountsFor(strip, sections), index, value);
    setDivideCounts(prev => ({ ...prev, [strip.id]: next }));
  };

  // The most sections a given strip could usefully be divided into: never
  // more zones than the card can address, and never more pieces than LEDs.
  const divideSectionsCap = strip => Math.max(2, Math.min(MAX_SPLIT_SECTIONS, Math.trunc(Number(strip?.pixelCount) || 0)));

  // Why Divide is unavailable, said the way the owner would say it. Empty
  // string means the control is live. Division reopens a verified plan
  // atomically, like the other direct Draw-mode edits.
  const divideBlockedReason = (strip, alreadySplit) => {
    if (alreadySplit) return 'Already divided into runs. Use Separate at existing run boundaries above, or edit the runs in Advanced wiring.';
    if (!planStripSplitCounts(strip?.pixelCount, 2)) return 'Needs at least 2 LEDs to divide. Increase the strip LED count first.';
    return '';
  };
  // "11, 10, 10, 10 LEDs" — the answer to "what will I get?" before committing.
  // The visible Wire editor owns reconciliation. Test & Install only reports
  // an incomplete plan; opening it must never repair or assign physical runs.
  useEffect(() => {
    if (wiring.locked) return;
    const stripIds = new Set(strips.map(strip => strip.id));
    const validStripRuns = wiring.runs.filter(run => run.type === 'strip' && stripIds.has(run.source?.stripId));
    const staleRunIds = new Set(wiring.runs.filter(run => run.type === 'strip' && !stripIds.has(run.source?.stripId)).map(run => run.id));
    const referencedRunIds = new Set(wiring.outputs.flatMap(output => output.runIds));
    const orphanedStripRuns = validStripRuns.filter(run => !referencedRunIds.has(run.id));
    const coveredStripIds = new Set(validStripRuns.map(run => run.source.stripId));
    const missingStrips = strips.filter(strip => !coveredStripIds.has(strip.id));
    const knownRunIds = new Set(wiring.runs.map(run => run.id));
    const hasStaleReferences = wiring.outputs.some(output => output.runIds.some(runId => !knownRunIds.has(runId) || staleRunIds.has(runId)));
    if (wiring.outputs.length && !staleRunIds.size && !orphanedStripRuns.length && !missingStrips.length && !hasStaleReferences) return;

    updateWiring(draft => {
      draft.runs = draft.runs.filter(run => !staleRunIds.has(run.id));
      const retainedRunIds = new Set(draft.runs.map(run => run.id));
      draft.outputs.forEach(output => {
        output.runIds = output.runIds.filter(runId => retainedRunIds.has(runId));
      });
      if (!draft.outputs.length) draft.outputs.push({ id: 'out1', name: 'Output 1', pin: 16, runIds: [] });
      const primary = draft.outputs[0];
      const assignedRunIds = new Set(draft.outputs.flatMap(output => output.runIds));
      for (const run of orphanedStripRuns) {
        if (!retainedRunIds.has(run.id) || assignedRunIds.has(run.id)) continue;
        primary.runIds.push(run.id);
        assignedRunIds.add(run.id);
      }
      for (const strip of missingStrips) {
        if (draft.runs.some(run => run.type === 'strip' && run.source?.stripId === strip.id)) continue;
        const run = makeRunForStrip(strip);
        const baseId = run.id;
        let suffix = 2;
        while (draft.runs.some(item => item.id === run.id)) run.id = `${baseId}-${suffix++}`;
        draft.runs.push(run);
        primary.runIds.push(run.id);
      }
    }, { changeKind: 'geometry', recordHistory: false });
  }, [strips, updateWiring, wiring.locked, wiring.runs, wiring.outputs]);

  const ensureRunsForAllStrips = draft => {
    const known = new Set(draft.runs.filter(run => run.type === 'strip').map(run => run.source?.stripId));
    const primary = draft.outputs[0];
    const stripsById = new Map(strips.map(strip => [strip.id, strip]));
    draft.runs.forEach(run => {
      if (run.type !== 'strip') return;
      const strip = stripsById.get(run.source?.stripId);
      if (!strip) return;
      const lastLed = Math.max(0, strip.pixelCount - 1);
      // The default, whole-strip run must track manual LED-count corrections.
      // Advanced split runs keep their range, but are clamped if it now falls
      // beyond the shortened strip.
      if (run.id === `run-${strip.id}`) {
        run.source = { ...run.source, from: 0, to: lastLed };
        return;
      }
      const from = Math.min(lastLed, Math.max(0, Number(run.source?.from) || 0));
      const to = Math.min(lastLed, Math.max(from, Number(run.source?.to) || from));
      run.source = { ...run.source, from, to };
    });
    strips.forEach(strip => {
      if (known.has(strip.id)) return;
      const run = makeRunForStrip(strip);
      draft.runs.push(run);
      primary.runIds.push(run.id);
    });
  };

  const nextOutputId = outputs => {
    let number = 1;
    while (outputs.some(output => output.id === `out${number}`)) number += 1;
    return `out${number}`;
  };

  const controlPins = new Set(activeBoardGpios([], standaloneController?.controls).map(item => item.pin));
  const boardPins = new Map();
  const headerPositions = new Map();
  wiringCard.profile?.groups.forEach(group => group.pins.forEach((pin, index) => {
    if (!Number.isInteger(pin.gpio)) return;
    boardPins.set(pin.gpio, pin);
    if (group.kind === 'header') headerPositions.set(pin.gpio, `${group.name} pin ${group.start + index * group.step}`);
  }));
  const pinPlace = pin => headerPositions.get(pin) || (wiringCard.cardId ? formatGpio(pin) : describeCardPinPlace(pin));
  const outputLimitReason = `Limit of ${wiringCard.maxOutputs} outputs`;
  const unavailabilityForPin = pin => {
    if (!wiringCard.supportedPins.includes(pin)) return 'Unavailable in card firmware';
    if (controlPins.has(pin)) return 'Used by a control';
    if (!wiringCard.availablePins.includes(pin)) {
      const boardPin = boardPins.get(pin);
      return boardPin?.installation || boardPin?.detail || 'Unavailable on this board';
    }
    return '';
  };

  const choicesForOutputs = (currentPin, canCreateOutput) => [...new Set([
    ...CARD_HARDWARE_CAPABILITIES.supportedOutputPins,
    ...(Number.isInteger(currentPin) ? [currentPin] : []),
  ])].map(pin => {
    const inUse = wiring.outputs.some(output => output.pin === pin);
    const reason = unavailabilityForPin(pin) || (!inUse && !canCreateOutput ? outputLimitReason : '');
    return { pin, reason, note: pin !== currentPin && inUse ? 'Share this output' : headerPositions.get(pin) };
  });

  // `recordHistory: false` is for the Add strip tool, which has already made
  // the strip's own undo step and wires it to its pin as part of that step.
  const assignStripGpio = (stripId, pin, { recordHistory = true } = {}) => {
    const selectedPin = Number(pin);
    const unavailable = unavailabilityForPin(selectedPin);
    if (unavailable) {
      setGpioError(`${formatGpio(selectedPin)} · ${unavailable}`);
      return `${formatGpio(selectedPin)} · ${unavailable}`;
    }
    const result = updateWiring(draft => {
      // A direct Draw-mode assignment is an intentional edit to the physical
      // plan. Reopen the plan first, so selecting a GPIO always applies and
      // invalidates the previous bench verification in the same undo step.
      if (draft.locked) {
        draft.locked = false;
        draft.verified = false;
        draft.runs.forEach(item => { item.verified = false; });
      }
      ensureRunsForAllStrips(draft);
      const members = new Set(svgLayerMembers(stripId));
      const runs = draft.runs.filter(item => item.type === 'strip' && members.has(item.source?.stripId));
      const runIds = members.size > 1 ? runs.map(run => run.id) : runs.slice(0, 1).map(run => run.id);
      assignWiringRunsToPin(draft, {
        runIds,
        pin: selectedPin,
        controls: standaloneController?.controls,
        supportedOutputPins: wiringCard.availablePins,
        maxOutputs: wiringCard.maxOutputs,
      });
    }, { changeKind: 'gpio', recordHistory });
    // The message is also handed back, for callers outside this panel (the
    // Sections board's wiring view) that have to show a refusal themselves.
    const message = result.ok ? '' : (wiring.locked
      ? 'Unlock wiring in Test & Install before changing GPIO.'
      : result.errors?.[0]?.message || 'That GPIO assignment could not be changed.');
    setGpioError(message);
    return message;
  };

  const assignFamilyGpio = (family, pin) => {
    const selectedPin = Number(pin);
    const unavailable = unavailabilityForPin(selectedPin);
    if (unavailable) {
      setConnectedError(`${formatGpio(selectedPin)} · ${unavailable}`);
      return;
    }
    const memberIds = new Set(family.memberIds);
    const result = updateWiring(draft => {
      ensureRunsForAllStrips(draft);
      const memberRuns = draft.runs.filter(run => run.type === 'strip' && memberIds.has(run.source?.stripId));
      if (memberRuns.length !== memberIds.size) throw new Error('Each section needs one complete wiring run before assigning the parent GPIO.');
      const runIds = new Set(memberRuns.map(run => run.id));
      const source = draft.outputs.find(output => output.runIds.length === runIds.size && output.runIds.every(runId => runIds.has(runId)));
      if (source && !draft.outputs.some(output => output.pin === selectedPin)) {
        source.pin = selectedPin;
        return;
      }
      draft.outputs.forEach(output => { output.runIds = output.runIds.filter(runId => !runIds.has(runId)); });
      // Remove vacated ports before counting capacity. A parent move from
      // GPIO 16 to 17 must not leave an empty GPIO 16 consuming a card output.
      draft.outputs = draft.outputs.filter(output => output.runIds.length || output.pin === selectedPin);
      let target = draft.outputs.find(output => output.pin === selectedPin);
      if (!target) {
        if (draft.outputs.length >= wiringCard.maxOutputs) throw new Error(`This card supports up to ${wiringCard.maxOutputs} GPIO outputs.`);
        target = { id: nextOutputId(draft.outputs), name: `Output ${draft.outputs.length + 1}`, pin: selectedPin, runIds: [] };
        draft.outputs.push(target);
      }
      target.runIds.push(...memberRuns.map(run => run.id));
    }, { changeKind: 'gpio' });
    setConnectedError(result.ok ? '' : (result.errors?.[0]?.message || 'The parent GPIO could not be changed.'));
  };

  const moveStripsInGpioOrder = (draggedStripIds, targetStripId, placement = 'before') => {
    const targetLayer = svgLayerStripId(stripById.get(targetStripId));
    const targetOutput = outputForStrip(targetStripId)?.id;
    const ids = (draggedStripIds || []).filter(id => {
      if (!id || id === targetStripId) return false;
      const layerId = svgLayerStripId(stripById.get(id));
      return !layerId || (layerId === targetLayer && outputForStrip(id)?.id === targetOutput);
    });
    if (!ids.length) return;
    updateWiring(draft => {
      ensureRunsForAllStrips(draft);
      moveStripRunsInOutputOrder(draft, { stripIds: ids, targetStripId, placement });
    }, { changeKind: 'route' });
  };
  // Word buttons for the same move: a thumb on a phone has no drag. Each is a
  // swap with the neighbour on the same output, so the pin never changes.
  const moveStripStep = (stripId, direction) => {
    const target = stripMoveTarget(wiring, strips, stripId, direction);
    if (!target) return;
    moveStripsInGpioOrder([stripId], target.targetStripId, target.placement);
  };

  // Reopen a locked plan so a Draw-mode edit always applies — same rationale
  // as assignStripGpio: direct edits here are intentional physical changes.
  const unlockDraft = draft => {
    if (!draft.locked) return;
    draft.locked = false;
    draft.verified = false;
    draft.runs.forEach(item => { item.verified = false; });
  };

  // Wiring direction: which end of the strip the data cable enters. Distinct
  // from reverseStrip, which flips the drawn path itself.
  const toggleRunDirection = run => updateWiring(draft => {
    unlockDraft(draft);
    const target = draft.runs.find(item => item.id === run.id);
    if (!target || target.type !== 'strip') return;
    if (target.directionPolicy === 'fixed') throw new Error('This run has a fixed physical direction.');
    target.physicalDirection = target.physicalDirection === 'source-reverse' ? 'source-forward' : 'source-reverse';
  }, { changeKind: 'direction', runIds: [run.id] });

  const gpioChoicesForStrip = stripId => {
    const output = outputForStrip(stripId);
    const members = new Set(svgLayerMembers(stripId));
    const runIds = new Set(wiring.runs.filter(run => run.type === 'strip' && members.has(run.source?.stripId)).map(run => run.id));
    const canCreateOutput = wiring.outputs.filter(item => item.runIds.some(id => !runIds.has(id))).length < wiringCard.maxOutputs;
    return choicesForOutputs(output?.pin, canCreateOutput);
  };
  const gpioChoicesForFamily = family => {
    const members = new Set(family.memberIds);
    const memberRuns = new Set(wiring.runs.filter(run => run.type === 'strip' && members.has(run.source?.stripId)).map(run => run.id));
    const outputsLeft = wiring.outputs.filter(output => output.runIds.some(runId => !memberRuns.has(runId))).length;
    const pins = new Set(family.memberIds.map(id => outputForStrip(id)?.pin));
    return choicesForOutputs(pins.size === 1 ? [...pins][0] : null, outputsLeft < wiringCard.maxOutputs);
  };
  // The Sections board's wiring view moves strips between outputs and along the
  // wire with these same handlers, so a drag there and a select here cannot
  // disagree about what is allowed.
  if (wiringActionsRef) wiringActionsRef.current = {
    symmetry: {
      choose: chooseSymmetryFold,
      // Why a strip cannot join a side ('' when it can), the same rule the inspector's side buttons use.
      blockReason: stripId => sideBlockReason(stripById.get(stripId)),
      // Move a strip to a side (at `index`, or the end), or on its own when `sideId` is null.
      moveToSide: (stripId, sideId, index) => {
        const current = symmetry?.sides.find(side => side.stripIds.includes(stripId))?.id || null;
        if (sideId === current) return '';
        const reason = sideBlockReason(stripById.get(stripId));
        if (sideId && reason) return reason;
        moveStripsToSide([stripId], sideId || null, index);
        return '';
      },
      step: (stripId, sideId, delta) => { stepStripInSide(stripId, sideId, delta); return ''; },
      flip: () => { flipSymmetry(); return ''; },
    },
    assignStripGpio, moveStripsInGpioOrder, gpioChoicesForStrip, outputForStrip, pinPlace,
    // Per-strip edits for the Layers panel: the same handlers the strip's own
    // settings use, so a count, flip or split there obeys every existing rule.
    setCount: (stripId, count) => {
      if (connectedFamilyForStrip(sectionFamilies, stripId)) {
        const result = correctConnectedSectionCount(stripId, count);
        setConnectedError(result.ok ? '' : result.error);
        return result.ok ? '' : result.error;
      }
      setStripLedCount(stripId, count);
      return '';
    },
    flipInfo: stripId => {
      const run = stripRuns.get(stripId);
      if (!run) return { flipped: false, reason: 'Not on an output yet' };
      const reason = splitStripIds.has(stripId) ? 'Split across runs: set direction per run in Specs'
        : run.directionPolicy === 'fixed' ? 'This run has a fixed direction' : '';
      return { flipped: run.physicalDirection === 'source-reverse', reason };
    },
    flip: stripId => { const run = stripRuns.get(stripId); if (run) toggleRunDirection(run); },
    // A part of a divided strip splits inside its strip (the family keeps every
    // LED); a strip on its own is cut in two. Either way the new strip's id comes back.
    split: stripId => {
      if (!connectedFamilyForStrip(sectionFamilies, stripId)) return state.splitStripInTwo?.(stripId) ?? null;
      const result = addConnectedSplit(stripId);
      setConnectedError(result.ok ? '' : result.error);
      if (!result.ok) return null;
      return result.stripId || null;
    },
    splitReason: stripId => wiring.locked ? 'Wiring is verified. Unlock it in Specs first'
      : (stripById.get(stripId)?.pixelCount || 0) < 2 ? 'Needs at least 2 LEDs' : '',
    // LEDs per metre, with the same handlers the strip's own density buttons use.
    // A part of a divided strip shares one density with the whole divided strip.
    densityChoices: DENSITY_OPTIONS,
    densityOf: stripId => stripDensity(stripId),
    densityScope: stripId => connectedFamilyForStrip(sectionFamilies, stripId)?.parentName || '',
    setDensity: (stripId, value) => {
      const family = connectedFamilyForStrip(sectionFamilies, stripId);
      if (family) {
        const result = setConnectedFamilyDensity(family.id, Number(value));
        setConnectedError(result.ok ? '' : result.error);
        return result.ok ? '' : result.error;
      }
      setStripPhysical(stripId, { ledsPerM: Number(value) });
      return '';
    },
    // A whole GPIO at once: every divided strip in one write, then the plain strips.
    setDensityMany: (stripIds, value) => {
      const familyIds = [...new Set(stripIds.map(id => connectedFamilyForStrip(sectionFamilies, id)?.id).filter(Boolean))];
      let message = '';
      if (familyIds.length) {
        const result = setConnectedFamilyDensity(familyIds, Number(value));
        setConnectedError(result.ok ? '' : result.error);
        if (!result.ok) message = result.error;
      }
      stripIds.filter(id => !connectedFamilyForStrip(sectionFamilies, id)).forEach(id => setStripPhysical(id, { ledsPerM: Number(value) }));
      return message;
    },
    // The most-used per-strip actions of the strip's own settings, for the Strip
    // options box. Each calls the same handler the matching control calls.
    divideInfo: stripId => {
      const strip = stripById.get(stripId);
      if (!strip) return { can: false, reason: 'This strip is not in the project', max: 2 };
      const reason = divideBlockedReason(strip, splitStripIds.has(stripId));
      return { can: !reason, reason, max: divideSectionsCap(strip) };
    },
    // An equal split. Returns { error, ids }: the new strips' ids, in order, so the caller can place them.
    // `counts` (optional) is an uneven plan: one LED count per section, adding up to the strip.
    divide: (stripId, sections, counts) => {
      const strip = stripById.get(stripId);
      const count = Number(sections);
      if (!strip) return { error: 'This strip is not in the project', ids: [] };
      const blocked = divideBlockedReason(strip, splitStripIds.has(stripId));
      if (blocked) return { error: blocked, ids: [] };
      if (!Number.isSafeInteger(count) || count < 2 || count > divideSectionsCap(strip)) {
        return { error: `Enter a whole number from 2 to ${divideSectionsCap(strip)}.`, ids: [] };
      }
      const plan = Array.isArray(counts) && counts.length === count ? planStripSplitFromCounts(strip.pixelCount, counts) : null;
      const divided = divideStripIntoSections(stripId, plan?.counts || planStripSplitCounts(strip.pixelCount, count)?.counts || count);
      if (!divided) return { error: 'This strip could not be divided. Check its path and runs in Advanced wiring, then try again.', ids: [] };
      return { error: '', ids: divided };
    },
    startFirstLightPick: stripId => {
      if (!stripRuns.get(stripId)) return 'This strip is not on an output yet.';
      onBeginFirstLedPicker(stripId);
      return '';
    },
    // The next free strip id, worked out the way the duplicate handler does, so the caller knows the copy's id.
    duplicate: stripId => {
      if (!stripById.get(stripId)) return '';
      let max = 0;
      for (const item of strips) { const match = /^strip-(\d+)$/.exec(item?.id || ''); if (match) max = Math.max(max, Number(match[1])); }
      duplicateStrip(stripId);
      return `strip-${max + 1}`;
    },
    removeInfo: stripId => (connectedFamilyForStrip(sectionFamilies, stripId) ? 'Merge this connected section first' : ''),
    remove: stripId => {
      if (!stripById.get(stripId) || connectedFamilyForStrip(sectionFamilies, stripId)) return false;
      removeStrip(stripId);
      return true;
    },
    // Combine works on the layout's own selection, as the Combine button does.
    combineInfo: stripIds => {
      const ids = new Set(selectedStripIds);
      const picked = [...new Set(stripIds)];
      if (picked.length < 2) return { can: false, reason: 'Select two or more strips to combine' };
      if (!picked.every(id => ids.has(id))) return { can: false, reason: 'Select those strips again to combine them' };
      return { can: true, reason: '' };
    },
    combine: stripIds => {
      const info = wiringActionsRef.current.combineInfo(stripIds);
      if (!info.can) return { error: info.reason, id: '' };
      let max = 0;
      for (const item of strips) { const match = /^strip-(\d+)$/.exec(item?.id || ''); if (match) max = Math.max(max, Number(match[1])); }
      mergeSelectedStrips();
      return { error: '', id: `strip-${max + 1}` };
    },
    // ── The rest of the old inspector's jobs, for Strip options, Wiring and Symmetry options ──
    // Length in metres, with the same handlers the strip's own Length field and +/- buttons use.
    lengthInfo: stripId => {
      const strip = stripById.get(stripId);
      if (!strip) return { metres: '', reason: 'This strip is not in the project' };
      const metres = formatMetersValue(stripMeters(
        (Number.isFinite(strip.svgLength) && strip.svgLength > 0) ? strip.svgLength : svgPathLength(strip.pathData),
        pxPerMm));
      return { metres, reason: connectedFamilyForStrip(sectionFamilies, stripId) ? 'Set each part by its LEDs' : '' };
    },
    setLength: (stripId, metres) => {
      if (connectedFamilyForStrip(sectionFamilies, stripId)) return 'Set each part by its LEDs';
      if (!(Number.isFinite(metres) && metres > 0)) return 'Enter a length above 0.';
      setStripPhysical(stripId, { lengthM: metres });
      return '';
    },
    scaleLength: (stripId, direction) => {
      if (connectedFamilyForStrip(sectionFamilies, stripId)) return 'Set each part by its LEDs';
      scaleStrip(stripId, direction > 0 ? 1 / 0.9 : 0.9);
      return '';
    },
    // Turns the drawn path around (the inspector's "Flip path direction"). A part of a divided strip cannot.
    flipPathInfo: stripId => (connectedFamilyForStrip(sectionFamilies, stripId) ? 'Merge the parts before flipping the whole path' : ''),
    flipPath: stripId => {
      if (!stripById.get(stripId)) return 'This strip is not in the project';
      if (connectedFamilyForStrip(sectionFamilies, stripId)) return 'Merge the parts before flipping the whole path';
      reverseStrip(stripId);
      return '';
    },
    // The parts of a divided strip, in order, with what each may do. Null when the strip is not divided.
    partsInfo: stripId => {
      const family = connectedFamilyForStrip(sectionFamilies, stripId);
      if (!family) return null;
      const members = family.memberIds.map(id => stripById.get(id)).filter(Boolean);
      const status = familyGeometryStatus(family, strips);
      return {
        familyId: family.id,
        parentName: family.parentName,
        ok: status.ok,
        error: status.ok ? '' : status.error,
        parts: members.map((member, index) => {
          const next = members[index + 1];
          const samePin = next ? outputForStrip(next.id)?.pin === (outputForStrip(member.id)?.pin ?? 16) : false;
          return {
            id: member.id,
            name: connectedPartDisplayName(member, family),
            pixelCount: member.pixelCount,
            hasNext: Boolean(next),
            canMerge: Boolean(next) && !wiring.locked && samePin,
            mergeReason: !next ? '' : wiring.locked ? 'Unlock wiring in Wiring first' : samePin ? '' : 'Put both parts on the same output to merge',
            canSplit: !wiring.locked && member.pixelCount >= 2,
            splitReason: wiring.locked ? 'Unlock wiring in Wiring first' : member.pixelCount < 2 ? 'At least 2 LEDs are needed' : '',
          };
        }),
      };
    },
    // Merge a part with the one after it; the same call the inspector's "Merge" button makes.
    mergeNext: stripId => {
      const result = mergeConnectedSection(stripId);
      setConnectedError(result.ok ? '' : result.error);
      return result.ok ? '' : result.error;
    },
    detachParts: stripId => {
      const family = connectedFamilyForStrip(sectionFamilies, stripId);
      if (!family) return 'This strip is not divided';
      detachSectionFamily(family.id);
      return '';
    },
    // A strip split across several runs can be separated at those runs, as the inspector offers.
    separateRunsInfo: stripId => {
      const strip = stripById.get(stripId);
      if (!strip || !splitStripIds.has(stripId)) return { offered: false, can: false, reason: '', count: 0, changesRanges: false };
      const plan = planSectionsAtRunBoundaries(strip, wiring);
      const group = layerGroups.find(item => (item.members || []).some(member =>
        (typeof member === 'string' ? member : member?.stripId) === stripId));
      const mappingIssue = runSeparationMappingIssue(strip, layoutSymmetry);
      const reason = !plan?.ok ? (plan?.error || '')
        : group ? `${group.name || 'This group'} renders as one card section. Ungroup it before choosing separate patterns.`
        : mappingIssue;
      return {
        offered: true, can: !reason, reason, count: plan?.counts?.length || 0,
        changesRanges: Boolean(plan?.ok && !group && !mappingIssue && separationChangesPatternRanges(stripId, compiledWiring)),
      };
    },
    separateRuns: stripId => {
      const info = wiringActionsRef.current.separateRunsInfo(stripId);
      if (!info.offered) return { error: 'This strip is not split across runs', ids: [] };
      if (!info.can) return { error: info.reason || 'The sections could not be separated.', ids: [] };
      const result = separateExistingRuns(stripId);
      setRunSeparationError(result?.ok ? '' : result?.error || 'The sections could not be separated.');
      if (!result?.ok) return { error: result?.error || 'The sections could not be separated.', ids: [] };
      if (info.changesRanges) enableLightPreview();
      return { error: '', ids: [] };
    },
    // Older projects: confirm the pins look right. Without it Save to card stays blocked.
    legacyGpioPending: () => Boolean(patchBoard?.dataWireCountNeedsReview),
    confirmLegacyGpio: () => { setPatchBoard(current => ({ ...current, dataWireCountNeedsReview: false })); return ''; },
    // Reflection points: a strip that has them plays them on the card.
    hasReflection: stripId => reflectionEditorPoints(stripById.get(stripId)).length > 0,
    removeReflection: stripId => {
      if (!reflectionEditorPoints(stripById.get(stripId)).length) return '';
      if (!onClearReflection) return 'Reflection points could not be removed here.';
      onClearReflection(stripId);
      return '';
    },
    // Move one step along the wire, the keyboard route for the drag.
    moveInfo: (stripId, direction) => (wiring.locked ? 'Wiring is locked' : stripMoveTarget(wiring, strips, stripId, direction) ? '' : 'Already at the end'),
    moveStep: (stripId, direction) => {
      if (wiring.locked) return 'Wiring is locked';
      if (!stripMoveTarget(wiring, strips, stripId, direction)) return '';
      moveStripStep(stripId, direction);
      return '';
    },
  };
  const newStripChoices = choicesForOutputs(addGpio, wiring.outputs.length < wiringCard.maxOutputs);
  const newStripPin = (newStripChoices.find(choice => choice.pin === addGpio && !choice.reason)
    || newStripChoices.find(choice => !choice.reason))?.pin;

  useEffect(() => {
    if (!pendingAddGpio || !strips.some(strip => strip.id === pendingAddGpio.stripIds[0])) return;
    // One strip per pass: each assignment rewrites the wiring the next one reads.
    const [stripId, ...rest] = pendingAddGpio.stripIds;
    assignStripGpio(stripId, pendingAddGpio.pin);
    setPendingAddGpio(rest.length ? { ...pendingAddGpio, stripIds: rest } : null);
  }, [pendingAddGpio, strips]);

  const stripsFirst = strips.length > 0 && !(selLayer && !existingStrip && !selStripId);
  const compactSingleWire = stripsFirst && !symmetry && gpioGroups.length === 1
    && selectedStrips.length <= 1 && sectionFamilies.length === 0 && compiledWiring?.ok
    && compiledWiring.runs.length === strips.length
    && compiledWiring.runs.every(run => run.type === 'strip')
    && new Set(compiledWiring.runs.map(run => run.source?.stripId)).size === strips.length
    && compiledWiring.zones.length === strips.length;

  const artworkInspector = (
    <Fragment key="artwork-inspector">
        {/* ── Layer list ── */}
        {/* For owners the imported layers are already strips in Wiring and Arrange,
            so the list only shows while they are working on artwork paths. */}
        {layers.length > 0 && (legacyInspector || pathSel.length > 0 || Boolean(selLayer)) && (
          <>
            <div className="panel-head">
              <span className="ttl">Artwork layers</span>
              <div className="la-head-tools">
                <span className="meta">{layers.length} {layers.length === 1 ? 'layer' : 'layers'}</span>
                <button title="Show all layers"
                        onClick={() => setHidden(h => { const n={...h}; layers.forEach(l=>{n[l.layerId]=false;}); return n; })}>
                  <EyeIcon/>
                </button>
                <button title="Hide all layers"
                        onClick={() => setHidden(h => { const n={...h}; layers.forEach(l=>{n[l.layerId]=true;}); return n; })}>
                  <EyeOffIcon/>
                </button>
              </div>
            </div>

            <div className="la-artwork-role">
              <span>Reference paths</span>
              <button type="button" className="btn" onClick={addAllStrips}
                      data-testid="artwork-create-all-strips"
                      aria-label={`+ All (${layers.length}) — ${strips.length ? 'Replace existing strips from all layers' : 'Create LED strips from all layers'}`}
                      title={strips.length ? 'Replace the existing strips using all artwork layers (A)' : `Create LED strips from all ${layers.length} layers (A)`}>
                {strips.length ? 'Replace all strips' : 'Make strips from all'}
              </button>
            </div>
            {svgWiringIssue && <p className="la-gpio-error" role="status">{svgWiringIssue}</p>}
            <div className="layers" style={{ overflow: 'auto', flex: '0 0 auto', maxHeight: '42%' }}>
              {/* Build ordered list: groups + layers in layerOrder, fallback to layers */}
              {(() => {
                const ordered = layerOrder.length > 0
                  ? layerOrder
                  : layers.map(l => ({ type: 'layer', id: l.layerId }));

                return ordered.map(item => {
                  // ── Group row ──
                  if (item.type === 'group') {
                    const group = layerGroups.find(g => g.groupId === item.id);
                    if (!group) return null;
                    const isGroupHidden = !!group._hidden;
                    const isStripGroup = group.type === 'strip';
                    const isDragTarget = layerDragOver === group.groupId;
                    return (
                      <div key={group.groupId}
                           draggable
                           onDragStart={e => {
                             if (!startedFromDragHandle(e)) { e.preventDefault(); return; }
                             e.dataTransfer.effectAllowed='move';
                             setLayerDragging(group.groupId);
                           }}
                           onDragOver={e => {
                             e.preventDefault();
                             if (isStripGroup && Array.from(e.dataTransfer.types).includes('application/x-lightweaver-strip')) {
                               setStripGroupDragOver(group.groupId);
                             } else if (!isStripGroup && Array.from(e.dataTransfer.types).includes('application/x-lightweaver-path')) {
                               setLayerDragOver(group.groupId);
                             } else {
                               setLayerDragOver(group.groupId);
                             }
                           }}
                           onDrop={e => {
                             e.preventDefault();
                             const draggedStripIds = readDraggedStripIds(e);
                             const draggedPaths = readDraggedPathEntries(e);
                             if (isStripGroup && draggedStripIds.length) addStripsToGroup(group.groupId, draggedStripIds);
                             else if (!isStripGroup && draggedPaths.length) addPathsToGroup(group.groupId, draggedPaths);
                             else if (layerDragging) reorderLayerOrder(layerDragging, group.groupId);
                             setLayerDragging(null);
                             setLayerDragOver(null);
                             setStripGroupDragOver(null);
                           }}
                           onDragLeave={() => setStripGroupDragOver(null)}
                           onDragEnd={() => { setLayerDragging(null); setLayerDragOver(null); setStripGroupDragOver(null); }}>
                        <div className="la-group-row"
                             style={{ background: stripGroupDragOver === group.groupId ? 'color-mix(in oklab, var(--accent) 16%, transparent)' : isDragTarget ? 'var(--accent-soft)' : undefined,
                                      opacity: isGroupHidden ? 0.45 : 1 }}>
                          <span data-drag-handle="true" className="la-grip"><DragHandleIcon/></span>
                          <button onClick={e => { e.stopPropagation(); toggleGroupHidden(group.groupId); }}>
                            {isGroupHidden ? <EyeOffIcon/> : <EyeIcon/>}
                          </button>
                          <button onClick={e => { e.stopPropagation(); toggleGroupExpanded(group.groupId); }}>
                            {group._expanded ? <ChevronDownIcon/> : <ChevronRightIcon/>}
                          </button>
                          <span style={{ color: 'var(--accent)', display:'flex', alignItems:'center' }}><GroupIcon/></span>
                          <InlineRename value={group.name} onCommit={n => renameGroup(group.groupId, n)}
                                        className="nm"/>
                          <span className="ct">
                            {group.members.length}{isStripGroup ? 's' : 'p'}
                          </span>
                          <button title="Ungroup" onClick={e => { e.stopPropagation(); deleteLayerGroup(group.groupId); }}>⊠</button>
                        </div>
                        {group._expanded && group.members.map((m, mi) => {
                          const memberId = m.stripId || m.pathId;
                          const memberHidden = !!hidden[memberId];
                          return (
                          <div key={memberId} className="la-subrow"
                               style={{ cursor: isStripGroup ? 'pointer' : 'default' }}
                               onClick={() => { if (isStripGroup) selectStrip(memberId); }}>
                            <span className="n">{mi+1}</span>
                            <button className="la-eye" style={{ opacity: 1 }}
                                    onClick={e => { e.stopPropagation(); setHidden(h => ({ ...h, [memberId]: !h[memberId] })); }}>
                              {memberHidden ? <EyeOffIcon/> : <EyeIcon/>}
                            </button>
                            {isStripGroup && (
                              <span className="layer-swatch" style={{ background: schematicStripColor({ id: memberId, color: m.color }, gpioColors) }}/>
                            )}
                            <span className="nm">{m.name}</span>
                            {isStripGroup ? (
                              <span className="len">{(m.pixelCount || 0).toLocaleString()} LEDs</span>
                            ) : m.svgLength > 0 && (
                              <span className="len">{Math.round(m.svgLength / pxPerMm)}mm</span>
                            )}
                            <button className="add" style={{ color: 'var(--text-faint)' }}
                                    onClick={e => {
                                      e.stopPropagation();
                                      setLayerGroups(prev => prev
                                        .map(g => g.groupId !== group.groupId ? g : { ...g, members: g.members.filter((_,i)=>i!==mi) })
                                        .filter(g => g.members.length > 0));
                                    }}>✕</button>
                          </div>
                          );
                        })}
                      </div>
                    );
                  }

                  // ── Layer row ──
                  const l = layers.find(lyr => lyr.layerId === item.id);
                  if (!l) return null;
                  const isHidden   = !!hidden[l.layerId];
                  const hasStrip   = strips.some(s => stripSourceKey(s) === l.layerId);
                  const isSel      = l.layerId === selLayerId;
                  const canExpand  = l.subPaths?.length > 1;
                  const isExpanded = !!expandedLayers[l.layerId];
                  const stripForLayer = strips.find(s => stripSourceKey(s) === l.layerId);
                  const isDragTarget  = layerDragOver === l.layerId;

                  return (
                    <div key={l.layerId}
                         draggable
                         onDragStart={e => {
                           if (!startedFromDragHandle(e)) { e.preventDefault(); return; }
                           e.dataTransfer.effectAllowed='move';
                           e.dataTransfer.setData('application/x-lightweaver-path', JSON.stringify([{
                             layerId: l.layerId,
                             pathId: l.layerId,
                             pathData: l.pathData,
                             name: l.name,
                             svgLength: l.svgLength,
                           }]));
                           setLayerDragging(l.layerId);
                         }}
                         onDragOver={e => { e.preventDefault(); setLayerDragOver(l.layerId); }}
                         onDrop={e => { e.preventDefault(); if (layerDragging) reorderLayerOrder(layerDragging, l.layerId); setLayerDragging(null); setLayerDragOver(null); }}
                         onDragEnd={() => { setLayerDragging(null); setLayerDragOver(null); }}>
                      <div className={`layer-row${isSel?' sel':''}${isHidden?' hidden':''}`}
                           style={{ borderTop: isDragTarget ? '2px solid var(--accent)' : undefined }}
                           onClick={() => selectLayer(l.layerId)}
                           onMouseEnter={() => setHoveredLayerId(l.layerId)}
                           onMouseLeave={() => setHoveredLayerId(null)}>
                        <span data-drag-handle="true" className="la-grip">
                          <DragHandleIcon/>
                        </span>
                        <button className="la-eye" title={isHidden?'Show':'Hide'}
                                onClick={e => { e.stopPropagation(); setHidden(h => ({ ...h, [l.layerId]: !h[l.layerId] })); }}>
                          {isHidden ? <EyeOffIcon/> : <EyeIcon/>}
                        </button>
                        {canExpand
                          ? <button className="la-eye" title={isExpanded?'Collapse':'Expand'}
                                    onClick={e => { e.stopPropagation(); setExpandedLayers(ex => ({ ...ex, [l.layerId]: !ex[l.layerId] })); }}
                                    style={{ opacity: 1 }}>
                              {isExpanded ? <ChevronDownIcon/> : <ChevronRightIcon/>}
                            </button>
                          : <span style={{ width:16, flexShrink:0 }}/>
                        }
                        <span className="layer-swatch" style={{ background: gpioColors.layerColors.get(l.layerId) || l._color }}/>
                        <InlineRename value={l.name} onCommit={n => renameLayer(l.layerId, n)}
                                      className="layer-name" showButton={isSel}/>
                        {hasStrip && (
                          <span className="la-stripdot" title="Select LED strip" style={{ cursor: 'pointer' }}
                                onClick={e => { e.stopPropagation(); if (stripForLayer) selectStrip(stripForLayer.id); }}/>
                        )}
                        {canExpand && (
                          <span style={{ fontSize:10, color:'var(--text-faint)', fontFamily:'var(--font-mono)', flexShrink:0 }}>
                            {l.subPaths.length}p
                          </span>
                        )}
                        {l.svgLength > 0 && (
                          <span className="layer-len">{Math.round(l.svgLength / pxPerMm)}mm</span>
                        )}
                        <button className="la-del" title="Delete layer"
                                onClick={e => { e.stopPropagation(); deleteLayer(l.layerId); }}>×</button>
                      </div>

                      {isExpanded && l.subPaths?.map(sp => {
                        const spHidden = !!hidden[sp.pathId];
                        const spSel    = pathSel.some(p => p.pathId === sp.pathId);
                        const pathTint = gpioColors.pathColors.get(sp.pathId);
                        const entry = { layerId: l.layerId, pathId: sp.pathId, pathData: sp.pathData, name: `${l.name} · ${sp.name}`, svgLength: sp.svgLength };
                        return (
                          <div key={sp.pathId}
                               draggable
                               className={`la-subrow${spSel ? ' sel' : ''}`}
                               onClick={e => togglePathSelection(entry, e.shiftKey || e.metaKey || e.ctrlKey)}
                               onDragStart={e => {
                                 if (!startedFromDragHandle(e)) { e.preventDefault(); return; }
                                 const payload = spSel && pathSel.length > 0 ? pathSel : [entry];
                                 e.dataTransfer.effectAllowed = 'move';
                                 e.dataTransfer.setData('application/x-lightweaver-path', JSON.stringify(payload));
                                 e.dataTransfer.setData('text/plain', payload.map(p => p.name).join(', '));
                                 if (!spSel) selectPaths([entry]);
                               }}
                               onDragOver={e => {
                                 if (!Array.from(e.dataTransfer.types).includes('application/x-lightweaver-path')) return;
                                 e.preventDefault();
                                 setLayerDragOver(sp.pathId);
                               }}
                               onDragLeave={() => setLayerDragOver(null)}
                               onDrop={e => {
                                 const draggedPaths = readDraggedPathEntries(e);
                                 if (!draggedPaths.length) return;
                                 e.preventDefault();
                                 e.stopPropagation();
                                 createLayerGroupFromEntries([...draggedPaths, entry]);
                                 setLayerDragOver(null);
                               }}
                               onMouseEnter={() => setHoveredSubPathId(sp.pathId)}
                               onMouseLeave={() => setHoveredSubPathId(null)}>
                            <span data-drag-handle="true" className="la-grip" style={{ color: spSel ? 'var(--accent)' : 'var(--text-faint)', flexShrink: 0 }}>
                              <DragHandleIcon/>
                            </span>
                            <button className="la-eye" style={{ opacity: 1 }}
                                    onClick={e => { e.stopPropagation(); setHidden(h => ({ ...h, [sp.pathId]: !h[sp.pathId] })); }}>
                              {spHidden ? <EyeOffIcon/> : <EyeIcon/>}
                            </button>
                            <InlineRename value={sp.name} onCommit={n => renameSubPath(l.layerId, sp.pathId, n)}
                                          className="nm" style={{
                                            '--part-tint': pathTint,
                                            color: spHidden ? 'var(--text-faint)' : 'var(--strip-name-ink, var(--part-tint, var(--text-mid)))',
                                          }}/>
                            <span className="len">
                              {sp.svgLength > 0 ? `${Math.round(sp.svgLength / pxPerMm)}mm` : ''}
                            </span>
                            <button className="add"
                                    onClick={e => { e.stopPropagation(); addSubPathStrip(sp, l); }}>+</button>
                          </div>
                        );
                      })}
                    </div>
                  );
                });
              })()}

              <div className="la-hint">
                Click rows to select · <strong>⇧/⌘ click</strong> adds · drag rows into groups
              </div>
            </div>
          </>
        )}

        {/* ── Path selection panel (mockup .la-pathsel) ── */}
        {pathSel.length > 0 && !selectionInPanel && (
          <div className="la-pathsel">
            <div className="la-sub-h">
              <span>{pathSel.length} path{pathSel.length > 1 ? 's' : ''} selected</span>
              <button className="meta" style={{ color: 'var(--text-faint)' }}
                      onClick={clearLayoutSelection}>✕</button>
            </div>
            <div style={{ maxHeight: 80, overflow: 'auto', marginBottom: 8 }}>
              {pathSel.map((p, i) => (
                <div key={p.pathId} style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 12,
                                              color: 'var(--text-mid)', padding: '2px 0' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--accent)',
                                 fontWeight: 'bold', width: 14, flexShrink: 0, textAlign: 'center' }}>{i + 1}</span>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                  {p.svgLength > 0 && (
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, flexShrink: 0, color: 'var(--text-faint)' }}>
                      {Math.round(p.svgLength / pxPerMm)}mm
                    </span>
                  )}
                  <button disabled={i === 0} style={{ fontSize: 11, padding: '0 3px', color: 'var(--text-faint)', opacity: i === 0 ? 0.3 : 1 }}
                          onClick={() => {
                            const a = [...pathSel]; [a[i-1], a[i]] = [a[i], a[i-1]];
                            selectPaths(a);
                            if (pathSelName) renameLayoutSelection(pathSelName); // keep the typed name across reorders
                          }}>↑</button>
                  <button disabled={i === pathSel.length - 1} style={{ fontSize: 11, padding: '0 3px', color: 'var(--text-faint)', opacity: i === pathSel.length - 1 ? 0.3 : 1 }}
                          onClick={() => {
                            const a = [...pathSel]; [a[i], a[i+1]] = [a[i+1], a[i]];
                            selectPaths(a);
                            if (pathSelName) renameLayoutSelection(pathSelName); // keep the typed name across reorders
                          }}>↓</button>
                  <button style={{ fontSize: 12, padding: '0 4px', color: 'var(--text-faint)' }}
                          onClick={() => {
                            const next = pathSel.filter((_, j) => j !== i);
                            selectPaths(next);
                            // Dropping to one path auto-names after it (reducer);
                            // otherwise keep whatever the user typed.
                            if (next.length > 1 && pathSelName) renameLayoutSelection(pathSelName);
                          }}>✕</button>
                </div>
              ))}
            </div>
            <input type="text" className="pm-input" style={{ height: 30, marginBottom: 8 }}
                   value={pathSelName} onChange={e => renameLayoutSelection(e.target.value)}
                   placeholder="Name…"/>
            <div className="la-merge">
              <button className="btn primary" style={{ flex: 1 }}
                      title="Create one composite strip from the selected paths"
                      onClick={() => addSelectedPathsAsStrips('merged')}>
                Merge strip
              </button>
              {pathSel.length >= 2 && (
                <>
                  <button className="btn"
                          title="Create separate LED strips from the selected paths"
                          onClick={() => addSelectedPathsAsStrips('separate')}>
                    Separate
                  </button>
                  <button className="btn"
                          title="Create separate LED strips and place them in one strip group"
                          onClick={() => addSelectedPathsAsStrips('grouped')}>
                    Strip group
                  </button>
                </>
              )}
            </div>
            {pathSel.length >= 2 && (
              <button className="btn ghost-sm" style={{ width: '100%', marginTop: 6, justifyContent: 'center' }}
                      title="Group the source artwork paths without creating LED strips"
                      onClick={createLayerGroup}>
                Layer group
              </button>
            )}
          </div>
        )}

        {/* Unmapped artwork has one creation action. Existing strips are edited
            only in their own row below, never in a second layer inspector. */}
        {selLayer && !existingStrip && !selStripId && !selectionInPanel && (
          <section className="la-artwork-create" aria-label="Add selected artwork as strip">
            <strong>{selLayer.name}</strong>
            <label>
              <span>LEDs</span>
              <input type="number" min="1" max={LED_COUNT_MAX}
                     value={editCounts[selLayer.layerId] ?? getLedCount(selLayer)}
                     aria-label="Layer LED count" inputMode="numeric"
                     onFocus={event => event.target.select()}
                     onChange={event => setEditCounts(current => ({ ...current,
                       [selLayer.layerId]: clampLedCount(event.target.value) }))}/>
            </label>
            <button type="button" className="btn" onClick={addStrip}
                    aria-label={`Create strip from ${selLayer.name}`}>Create strip from artwork</button>
          </section>
        )}
    </Fragment>
  );

  const arrangeInspector = stripInspector => !starterLayoutActive && stripsFirst
    ? [stripInspector, artworkInspector]
    : [artworkInspector, !starterLayoutActive && stripInspector];

  return (
    <>

        {starterLayoutActive && !drawMode && !pendingDraw && (
          <PrimitiveStarter
            currentPixelCount={starterLedCountFromProject({ strips, portRoles })}
            defaultDensity={density}
            ledType={ledType}
            onLedTypeChange={setLedType}
            onImport={() => fileRef.current?.click()}
            onCreate={createStarterPrimitive}
            onPreviewChange={onStarterPreviewChange}
            onFreeDraw={() => {
              clearStarterLayout();
              setWaypoints([]);
              setGhostPt(null);
              setDrawMode(true);
            }}/>
        )}

        {error && (
          <div className="la-error-banner">
            <span style={{ flex: 1 }}>{error}</span>
            <button onClick={() => setError(null)}>✕</button>
          </div>
        )}

        {/* Draw mode hint */}
        {drawMode && (
          <div className="la-draw-hint">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <strong style={{ color: 'var(--text-hi)' }}>Drawing mode</strong>
              <button style={{ fontSize: 11, color: 'var(--accent)', padding: '0 4px' }}
                      onClick={() => { setDrawMode(false); setWaypoints([]); setGhostPt(null); }}>
                Cancel (Esc)
              </button>
            </div>
            {waypoints.length >= 1 && drawStats && (
              <span className="lw-draw-live" data-testid="draw-live-readout">
                {waypoints.length} point{waypoints.length !== 1 ? 's' : ''}
                {' · '}{formatMetersValue(drawStats.meters)} m · {drawStats.leds} LED{drawStats.leds !== 1 ? 's' : ''} so far
              </span>
            )}
            <span className="lw-draw-keys">
              Click to add points · Double-click or Enter to finish · Esc to cancel
            </span>
            {waypoints.length >= 2 && (
              <button
                className="btn primary"
                style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
                onClick={() => completeDraw()}>
                Finish path
              </button>
            )}
          </div>
        )}

        {/* Pending draw naming panel */}
        {pendingDraw && (
          <div className="la-pending">
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', marginBottom: 8 }}>
              Name your new strip
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input
                ref={pendingDrawNameRef}
                type="text"
                value={pendingDrawName}
                onChange={e => setPendingDrawName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') confirmDraw(); if (e.key === 'Escape') cancelDraw(); }}
                placeholder="Strip name…"
                autoFocus
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                <span style={{ color: 'var(--text-mid)', width: 72, flexShrink: 0 }}>LEDs</span>
                <div className="lw-led-nudge">
                  <button type="button" className="btn" aria-label="One LED fewer" title="Nudge the count down 1"
                          onClick={() => setPendingDrawCount(clampLedCount(pendingDrawCount - 1))}>−</button>
                  <input type="number" min="1" max={LED_COUNT_MAX}
                         value={pendingDrawCount}
                         aria-label="New strip LED count"
                         inputMode="numeric"
                         onFocus={e => e.target.select()}
                         onChange={e => setPendingDrawCount(clampLedCount(e.target.value))}/>
                  <button type="button" className="btn" aria-label="One LED more" title="Nudge the count up 1"
                          onClick={() => setPendingDrawCount(clampLedCount(pendingDrawCount + 1))}>+</button>
                </div>
              </div>
              <span className="lw-draw-keys">
                Count comes from your path length at this strip's density — nudge to match the real strip.
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn primary" style={{ flex: 1, justifyContent: 'center' }} onClick={confirmDraw}>
                  + Add Strip
                </button>
                <button className="btn" onClick={cancelDraw}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {addChooserOpen && !starterLayoutActive && (
          <section ref={shapeChooserRef} className="la-add-strip-chooser lw-shape-chooser" data-testid="layout-add-strip-chooser"
                   aria-label="New strip shape"
                   onKeyDown={event => {
                     if (event.key !== 'Escape') return;
                     event.stopPropagation();
                     onCloseShapes();
                   }}>
            <div className="la-shape-heading">
              <strong>New LED strip</strong>
              <button type="button" className="btn" onClick={onCloseShapes}>Back to layout</button>
            </div>
            <div className="lw-shape-tiles">
              {addShapeTiles.map(tile => (
                <button key={tile.key} type="button" className="btn lw-shape-tile"
                        aria-label={tile.label}
                        title={tile.key === 'free' ? 'Draw any path — its length sets the LEDs'
                          : tile.key === 'import' ? 'Import an SVG of your artwork'
                          : `Add a ${tile.label.toLowerCase()} sized for the LEDs below`}
                        onClick={() => pickAddShape(tile.key)}>
                  {SHAPE_ICONS[tile.key]}
                  <span className="lw-shape-tile-label" aria-hidden="true">{tile.label}</span>
                </button>
              ))}
            </div>
            <div className="row la-strip-physical-row la-add-strip-physical-row">
              <div className="la-strip-physical-field">
                <span className="k">LEDs</span>
                <div className="la-led-count-field">
                  <button type="button" className="btn" aria-label="One new LED fewer"
                          onClick={() => setLinkedAddCount(addLedCount - 1)}>−</button>
                  <input type="number" min="1" max={LED_COUNT_MAX} step="1"
                         value={addLedCount}
                         aria-label="New strip LEDs"
                         inputMode="numeric"
                         onFocus={e => e.target.select()}
                         onChange={e => setLinkedAddCount(e.target.value)}/>
                  <button type="button" className="btn" aria-label="One new LED more"
                          onClick={() => setLinkedAddCount(addLedCount + 1)}>+</button>
                </div>
              </div>
              <div className="la-strip-physical-field">
                <span className="k">Size</span>
                <div className="la-size-ctrl">
                  <button type="button" className="btn" aria-label="Make new strip smaller"
                          onClick={() => scaleAddStrip(0.9)}>−</button>
                  <label className="la-size-readout">
                    <input type="number" min="0.001" step="0.001"
                           value={addLengthDraft}
                           aria-label="New strip size in metres"
                           inputMode="decimal"
                           onFocus={e => e.target.select()}
                           onChange={e => setAddLengthDraft(e.target.value)}
                           onBlur={commitAddLength}
                           onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}/>
                    <span>m</span>
                  </label>
                  <button type="button" className="btn" aria-label="Make new strip bigger"
                          onClick={() => scaleAddStrip(1 / 0.9)}>+</button>
                </div>
              </div>
            </div>
            <div className="row la-strip-output-row la-add-strip-output-row">
              <div className="la-gpio-wrap">
                <select className="la-gpio-select" aria-label="New strip GPIO output"
                        value={newStripPin ?? ''} onChange={event => setAddGpio(Number(event.target.value))}>
                  {newStripPin === undefined && <option value="">No available pin</option>}
                  <GpioOptions choices={newStripChoices} />
                </select>
              </div>
              <div className="la-strip-density" data-testid="add-strip-density-control"
                   role="group" aria-label="New strip density">
                {DENSITY_OPTIONS.map(option => (
                  <button key={option} type="button"
                          className={`btn${addDensity === option ? ' is-selected' : ''}`}
                          aria-label={`${option} LEDs/m`}
                          aria-pressed={addDensity === option}
                          onClick={() => setLinkedAddDensity(option)}>{option}/m</button>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* ── Add strip + strips list ── */}
        {arrangeInspector(
          <Fragment key="strip-inspector">
            {!stripsFirst && <div className="panel-divider"/>}
            {/* Owners edit strips in Wiring, Arrange and the options boxes. This
                inspector shows only for the flow that needs it, so the strip
                list and editor below stay out of it. */}
            {!legacyInspector && firstLedPicker && (
              <div className="la-first-light-flow" data-testid="first-light-flow">
                <p className="hint">Click the LED on the strip that should be number 1.</p>
                <button type="button" className="btn" aria-label="Cancel first LED selection"
                        onClick={() => onCancelFirstLedPicker()}>Cancel first light</button>
                {firstLedError && <div className="la-gpio-error" role="alert">{firstLedError.message}</div>}
              </div>
            )}
            {legacyInspector && !compactSingleWire && <div className="panel-head la-led-strips-heading">
              <span className="ttl">LED strips</span>
              <span className="meta">
                {selectedStrips.length > 1 ? `${selectedStrips.length} sel · ` : ''}
                {physicalStripCount} {physicalStripCount === 1 ? 'strip' : 'strips'}
                {sectionFamilies.length > 0 ? ` · ${sectionFamilies.reduce((sum, family) => sum + family.memberIds.length, 0)} parts` : ''}
                {!stripsFirst && ` · ${totalLeds.toLocaleString()} LEDs`}
              </span>
            </div>}
            {legacyInspector && patchBoard?.dataWireCountNeedsReview && (
              <div className="lw-legacy-confirm" role="alert" data-testid="legacy-gpio-confirm">
                <span>Older project — confirm each strip&apos;s GPIO looks right.</span>
                <button type="button" className="btn"
                        onClick={() => setPatchBoard(current => ({ ...current, dataWireCountNeedsReview: false }))}>
                  Looks right
                </button>
              </div>
            )}
            {(projectWarnings || []).filter(warning => warning.scope === 'kaleidoscope').map(warning => {
              const affected = strips.find(strip => strip.id === warning.stripId);
              return (
                <div key={`${warning.stripId}:${warning.code}`} className="lw-legacy-confirm" role="alert">
                  <span>{warning.message || `${affected?.name || warning.stripId}: Kaleidoscope mapping needs recovery.`}</span>
                  {!legacyInspector && affected && onClearReflection && (
                    <button type="button" className="btn" onClick={() => onClearReflection(affected.id)}>Remove reflection points</button>
                  )}
                  {legacyInspector && affected?.pixelCount >= 2 && (
                    <button type="button" className="btn" onClick={() => {
                      // Selecting is what opens the strip's panel now, and the
                      // kaleidoscope editor lives inside it.
                      selectStrip(affected.id);
                      onToggleKaleidoscope(affected.id, createDefaultKaleidoscope(affected.pixelCount));
                    }}>Reset and edit</button>
                  )}
                </div>
              );
            })}
            {legacyInspector && selectedStrips.length > 1 && (
              <div className="la-batch">
                <div className="la-batch-head">
                  <span>{selectedStrips.length} strips selected</span>
                  <button title="Clear strip selection" onClick={clearLayoutSelection}>✕</button>
                </div>
                <div className="la-batch-list">
                  {selectedStrips.map((s, i) => (
                    <span key={s.id} className="la-batch-chip" title={s.name}>
                      <span className="layer-swatch" style={{ background: schematicStripColor(s, gpioColors), width: 8, height: 8 }}/>
                      {i + 1}. {s.name}
                    </span>
                  ))}
                </div>
                <div className="la-batch-actions">
                  <input
                    type="text"
                    value={stripSelectionName}
                    onChange={e => renameLayoutSelection(e.target.value)}
                    placeholder="Group or merged strip name..."
                  />
                  <button className="btn" title="Organize selected strips as one expandable group (G)" onClick={groupSelectedStrips}>
                    <GroupIcon/> Group
                  </button>
                  <button className="btn primary" title="Combine selected strips into one composite strip (M)" onClick={mergeSelectedStrips}>
                    Combine into one strip
                  </button>
                </div>
              </div>
            )}
            {legacyInspector && <div ref={stripListRef} className="layers" style={{ flex: '0 0 auto', minHeight: 0, paddingBottom: 4 }}>
              {/* Without symmetry, GPIO groups are physical data chains ordered
                  from the card outward. With symmetry, each side is a group in
                  the order the pattern flows, then the strips on their own. */}
              {listGroups.map(group => {
                const { output, linkedStrips = [], sectionCount } = group;
                const groupedStrips = group.strips;
                const sideView = group.kind !== 'wire';
                if (group.kind === 'own' && !groupedStrips.length && !sideDragActive) return null;
                const groupLeds = groupedStrips.reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
                const svgLayerCount = new Set([...groupedStrips, ...linkedStrips].map(svgLayerStripId).filter(Boolean)).size;
                const tintStyle = sideView
                  ? (group.kind === 'side' ? { '--side-tint': sideTint(group.sideIndex) } : undefined)
                  : { '--gpio-tint': group.color };
                const dropSideId = group.kind === 'side' ? group.side.id : null;
                const acceptsStrips = event => Array.from(event.dataTransfer.types).includes('application/x-lightweaver-strip');
                return (
                <section key={group.key}
                         className={`la-gpio-group${sideView ? ` la-side-group is-${group.kind}` : ''}${stripGroupDragOver === `side:${group.key}` ? ' is-drop-target' : ''}`}
                         data-testid={sideView ? `side-group-${group.key}` : `gpio-group-${output.pin}`}
                         aria-label={sideView ? (group.side?.label || 'On its own') : undefined}
                         style={tintStyle}
                         onDragOver={sideView ? event => {
                           if (!acceptsStrips(event)) return;
                           event.preventDefault();
                           setStripGroupDragOver(`side:${group.key}`);
                         } : undefined}
                         onDragLeave={sideView ? event => {
                           if (!event.currentTarget.contains(event.relatedTarget)) setStripGroupDragOver(null);
                         } : undefined}
                         onDrop={sideView ? event => {
                           const draggedStripIds = readDraggedStripIds(event);
                           if (!draggedStripIds.length) return;
                           event.preventDefault();
                           moveStripsToSide(draggedStripIds, dropSideId);
                           setStripGroupDragOver(null);
                           setSideDragActive(false);
                         } : undefined}>
                  {!sideView && !singleFamilyOutput(groupedStrips, linkedStrips)
                    && !(installerSetup && groupedStrips.length === 1 && linkedStrips.length === 0) && <div className="la-gpio-group-head">
                    <span title={pinPlace(output.pin)} data-tooltip={pinPlace(output.pin)}>GPIO {output.pin}</span>
                    <span data-testid="layout-output-inventory">{outputInventory(output, sectionCount)}</span>
                  </div>}
                  {sideView && <div className="la-side-head">
                    <span className="la-side-name">{group.side?.label || 'On its own'}</span>
                    {group.kind === 'side' && group.sideIndex % 2 === 1 && (() => {
                      const flipped = sideFlipped(symmetry, group.sideIndex);
                      const turning = symmetry.sides.filter((_, index) => index % 2 === 1).map(side => side.label);
                      const names = turning.join(' and ');
                      const source = symmetry.sides[0]?.label || 'Side 1';
                      return <>
                        <span className="la-side-runs" data-testid={`side-runs-${group.side.id}`}>
                          {flipped ? 'Mirror image' : 'Same direction'}
                        </span>
                        <button type="button" className="btn la-side-flip"
                                data-testid={`side-flip-${group.side.id}`}
                                aria-label={`Flip ${names}`}
                                title={`${names} ${turning.length > 1 ? 'play' : 'plays'} ${flipped ? 'as a mirror image of' : 'the same way round as'} ${source}. Flip turns ${turning.length > 1 ? 'them' : 'it'} over.`}
                                onClick={flipSymmetry}>Flip</button>
                      </>;
                    })()}
                    <span className="la-side-meta">{groupLeds} LEDs</span>
                  </div>}
                  {group.kind === 'side' && !groupedStrips.length && <p className="la-side-empty">No strips yet. Drag one here.</p>}
                  {group.kind === 'own' && !groupedStrips.length && <p className="la-side-empty">Drop here to play on its own.</p>}
                  {!sideView && svgLayerCount > 1 && <p className="la-gpio-error" role="status">
                    {formatGpio(output.pin)} is shared by {svgLayerCount} SVG layers.
                  </p>}
                  {linkedStrips.length > 0 && <div className="la-gpio-linked">Continues {linkedStrips.map(strip => displayStripName(strip, sectionFamilies)).join(', ')}</div>}
                  {groupedStrips.map(s => {
                const isSel = s.id === (selStripId || existingStrip?.id);
                const isBatchSel = selectedStripIds.includes(s.id);
                // The Selected strip module belongs to the selected strip, and
                // to nothing else. It used to be driven by a per-row expander
                // that drifted out of step with the selection: adding a second
                // strip left the FIRST strip's panel open — the one no longer
                // selected — while the newly selected strip showed no panel at
                // all. Measured, not guessed.
                //
                // Following the selection rather than an expander also means it
                // follows a strip picked on the artwork, not just one clicked in
                // this list, and it guarantees exactly one panel. Two open at
                // once put two "GPIO output" pickers and two size fields on
                // screen with identical labels and no way to tell which strip
                // was about to change.
                const isOpen = s.id === panelStripId;
                const selectedDensity = stripDensity(s.id);
                const densityChoices = DENSITY_OPTIONS.includes(selectedDensity)
                  ? DENSITY_OPTIONS
                  : [...DENSITY_OPTIONS, selectedDensity].sort((a, b) => a - b);
                const partTint = schematicStripColor(s, gpioColors);
                const run = stripRuns.get(s.id);
                const isSplit = splitStripIds.has(s.id);
                const svgLayerId = svgLayerStripId(s);
                const layerSharesPin = svgLayerId && svgLayerMembers(s.id).length > 1;
                const runSeparation = isSplit ? planSectionsAtRunBoundaries(s, wiring) : null;
                const runSeparationGroup = layerGroups.find(group => (group.members || []).some(member =>
                  (typeof member === 'string' ? member : member?.stripId) === s.id));
                const separationMappingIssue = isSplit ? runSeparationMappingIssue(s, layoutSymmetry) : '';
                const separationChangesRanges = runSeparation?.ok && !runSeparationGroup && !separationMappingIssue
                  && separationChangesPatternRanges(s.id, compiledWiring);
                const connectedFamily = connectedFamilyForStrip(sectionFamilies, s.id);
                const connectedMembers = connectedFamily
                  ? connectedFamily.memberIds.map(id => stripById.get(id)).filter(Boolean)
                  : [];
                const nextConnectedMember = connectedFamily
                  ? connectedMembers[connectedFamily.memberIds.indexOf(s.id) + 1]
                  : null;
                const partName = connectedPartDisplayName(s, connectedFamily);
                const connectedStatus = connectedFamily
                  ? familyGeometryStatus(connectedFamily, strips)
                  : { ok: true };
                const stripTargets = sectionTargetsByStrip.get(s.id) || [];
                const routePins = wiring.outputs.filter(candidate => candidate.runIds.some(runId =>
                  wiring.runs.some(candidateRun => candidateRun.id === runId && candidateRun.type === 'strip' && candidateRun.source?.stripId === s.id)))
                  .map(candidate => candidate.pin);
                const stripPin = outputForStrip(s.id)?.pin ?? 16;
                const pinLabel = formatGpio(routePins.length ? routePins.join(' + ') : stripPin);
                const countRoute = `#${STRIP_DISCOVERY_ROUTE}${installerSetup ? '&installer=1' : ''}${installerSetup && routePins.length === 1 ? `&pin=${routePins[0]}` : ''}`;
                const stripPinChoices = isOpen ? gpioChoicesForStrip(s.id) : [];
                const pinEditLocked = Boolean(connectedFamily && (wiring.locked || !connectedStatus.ok));
                const unavailableStripPin = unavailabilityForPin(stripPin);
                const pinChoiceProblem = unavailableStripPin ? `${formatGpio(stripPin)} · ${unavailableStripPin}`
                  : (isOpen && !stripPinChoices.some(choice => choice.pin !== stripPin && !choice.reason)
                    ? 'No other pin is available.' : '');
                // Keep the typed draft verbatim so clearing, decimals and
                // out-of-range values remain visible until the owner fixes them.
                // The default is 4 — the task brief's example (41 → 11,10,10,10).
                const divideCap = divideSectionsCap(s);
                const divideSectionsDraft = Object.prototype.hasOwnProperty.call(divideSections, s.id)
                  ? divideSections[s.id]
                  : String(Math.min(4, divideCap));
                const parsedDivideSections = Number(divideSectionsDraft);
                const divideSectionsValid = /^\d+$/.test(divideSectionsDraft)
                  && Number.isSafeInteger(parsedDivideSections)
                  && parsedDivideSections >= 2
                  && parsedDivideSections <= divideCap;
                const divideSectionsValue = divideSectionsValid ? parsedDivideSections : null;
                const divideSectionError = `Enter a whole number from 2 to ${divideCap}.`;
                const divideDisabledReason = divideBlockedReason(s, isSplit)
                  || (!divideSectionsValid ? divideSectionError : '');
                // Place in the side: flow position (1-based) when in a side.
                const sideStripIds = group.kind === 'side' ? group.side.stripIds : [];
                const flowPosition = sideStripIds.indexOf(s.id) + 1;
                const stripMenu = (
                      <details className="la-strip-menu" onClick={event => event.stopPropagation()}
                               onKeyDown={event => {
                                 if (event.key !== 'Escape') return;
                                 event.preventDefault();
                                 event.stopPropagation();
                                 event.currentTarget.open = false;
                                 event.currentTarget.querySelector('summary')?.focus();
                               }}>
                        <summary aria-label="More strip actions" title="More strip actions">More actions <ChevronDownIcon/></summary>
                        <div className="la-strip-menu-popover" role="group" aria-label={`More actions for ${s.name}`}>
                            <button className="btn" aria-label="Flip path direction"
                                    data-caption="Swap the first LED and reverse playback. Save to apply on the card."
                                    title="Flip the drawing path so pixel 0 swaps ends"
                                    aria-pressed={s.reversed === true}
                                    disabled={!!connectedFamily}
                                    onClick={() => reverseStrip(s.id)}>
                              Flip path
                            </button>
                            <button className={`btn${kaleidoscopeEditor?.stripId === s.id ? ' active' : ''}`}
                                    ref={element => {
                                      if (element) kaleidoscopeTriggerRefs.current.set(s.id, element);
                                      else kaleidoscopeTriggerRefs.current.delete(s.id);
                                    }}
                                    aria-label="Edit Kaleidoscope reflection points"
                                    data-caption="Edit Kaleidoscope reflection points"
                                    title="Edit Kaleidoscope reflection points"
                                    disabled={s.pixelCount < 2}
                                    onClick={event => {
                                      event.currentTarget.closest('details').open = false;
                                      onToggleKaleidoscope(s.id);
                                      window.requestAnimationFrame(() => {
                                        kaleidoscopeTriggerRefs.current.get(s.id)?.closest('.la-strip-inspector')
                                          ?.querySelector('.la-kaleidoscope-panel button')?.focus();
                                      });
                                    }}>
                              Reflection points
                            </button>

                          {(() => {
                            const up = stripMoveTarget(wiring, strips, s.id, 'up');
                            const down = stripMoveTarget(wiring, strips, s.id, 'down');
                            return <>
                              <button type="button" className="btn" disabled={!up || wiring.locked}
                                      onClick={() => moveStripStep(s.id, 'up')}>Move up the wire</button>
                              <button type="button" className="btn" disabled={!down || wiring.locked}
                                      onClick={() => moveStripStep(s.id, 'down')}>Move down the wire</button>
                            </>;
                          })()}
                          <button type="button" className="btn"
                                  data-caption="Duplicate this strip"
                                  title="Duplicate strip"
                                  onClick={() => duplicateStrip(s.id)}>Duplicate strip</button>
                          <button type="button" className="btn danger"
                                  disabled={!!connectedFamily}
                                  title={connectedFamily ? 'Merge this connected section first' : 'Remove strip'}
                                  onClick={() => removeStrip(s.id)}>Remove strip</button>
                        </div>
                      </details>
                );
                return (
                  <div key={s.id} data-strip-id={s.id}
                       className={`la-strip-item${isOpen ? ' is-editing' : ''}`}>
                  {connectedFamily && familyLeadIds.has(s.id) && <div className="lw-family-header" data-testid="connected-parent"
                      aria-label={`Physical strip ${connectedFamily.parentName}`}>
                    <div className="lw-family-title">
                      <span>Physical strip</span><strong>{connectedFamily.parentName}</strong>
                      <span>{connectedMembers.length} parts · {connectedMembers.reduce((sum, member) => sum + member.pixelCount, 0)} LEDs</span>
                    </div>
                    <div className="lw-family-controls">
                      <label><span>Reel density</span>
                        <select aria-label={`${connectedFamily.parentName} shared reel density`}
                            value={connectedMembers.every(member => stripDensity(member.id) === selectedDensity) ? selectedDensity : ''}
                            disabled={wiring.locked}
                            onChange={event => {
                              const result = setConnectedFamilyDensity(connectedFamily.id, Number(event.target.value));
                              setConnectedError(result.ok ? '' : result.error);
                            }}>
                          <option value="" disabled>Mixed</option>
                          {densityChoices.map(value => <option key={value} value={value}>{value} LEDs/m</option>)}
                        </select>
                      </label>
                      <label><span>All parts GPIO</span>
                        <select aria-label={`${connectedFamily.parentName} shared GPIO output`}
                            value={connectedMembers.every(member => (outputForStrip(member.id)?.pin ?? 16) === (outputForStrip(s.id)?.pin ?? 16)) ? (outputForStrip(s.id)?.pin ?? 16) : ''}
                            disabled={wiring.locked}
                            onChange={event => assignFamilyGpio(connectedFamily, Number(event.target.value))}>
                          <option value="" disabled>Mixed outputs</option>
                          <GpioOptions choices={gpioChoicesForFamily(connectedFamily)} />
                        </select>
                      </label>
                    </div>
                  </div>}
                  <div
                       className={`la-strip-row${installerSetup ? ' la-installer-strip-row' : ''}${connectedFamily ? ' la-part-row' : ''}${isSel ? ' sel' : ''}${droppedStripIds.includes(s.id) ? ' is-dropped' : ''}${stripGroupDragOver === `strip:${s.id}` ? ' is-drop-target' : ''}`}
                       draggable
                       title={sideView ? 'Drag to another side, or up and down to change the order the pattern flows' : 'Drag to change physical wire order'}
                       onDragStart={e => {
                         const ids = selectedStripIds.includes(s.id) ? selectedStripIds : [s.id];
                         e.dataTransfer.effectAllowed = 'move';
                         e.dataTransfer.setData('application/x-lightweaver-strip', JSON.stringify(ids));
                         e.dataTransfer.setData('text/plain', ids.join(','));
                         // Preserve the native drag session, so this uses a direct class
                         // rather than React state for the lift feedback.
                         e.currentTarget.classList.add('is-dragging');
                         // An empty "On its own" group appears as a drop target,
                         // after the drag session has started.
                         if (sideView) window.setTimeout(() => setSideDragActive(true), 0);
                       }}
                       onDragOver={e => {
                         if (!Array.from(e.dataTransfer.types).includes('application/x-lightweaver-strip')) return;
                         e.preventDefault();
                         setStripGroupDragOver(`strip:${s.id}`);
                       }}
                       onDragLeave={() => setStripGroupDragOver(null)}
                       onDrop={e => {
                         const draggedStripIds = readDraggedStripIds(e);
                         if (!draggedStripIds.length) return;
                         e.preventDefault();
                         e.stopPropagation();
                         const bounds = e.currentTarget.getBoundingClientRect();
                         const placement = e.clientY > bounds.top + bounds.height / 2 ? 'after' : 'before';
                         // Sides: the drop sets the flow order. Data wires: the wire order.
                         if (sideView) {
                           moveStripsToSide(draggedStripIds, dropSideId,
                             dropSideId ? sideStripIds.indexOf(s.id) + (placement === 'after' ? 1 : 0) : undefined);
                           setSideDragActive(false);
                         } else moveStripsInGpioOrder(draggedStripIds, s.id, placement);
                         setDroppedStripIds(draggedStripIds);
                         window.setTimeout(() => setDroppedStripIds([]), 220);
                         setStripGroupDragOver(null);
                       }}
                       onDragEnd={e => {
                         e.currentTarget.classList.remove('is-dragging');
                         setStripGroupDragOver(null);
                         setSideDragActive(false);
                       }}
                       onMouseEnter={sideView ? () => setMirrorEchoFocus(s.id) : undefined}
                       onMouseLeave={sideView ? () => setMirrorEchoFocus(null) : undefined}
                       style={{ '--part-tint': partTint, opacity: hidden[s.id] ? 0.4 : 1,
                                outline: stripGroupDragOver === `strip:${s.id}` ? '1px solid var(--accent)' : undefined,
                                outlineOffset: -1 }}
                       onClick={e => {
                         if (patternPicker) closePatternPicker(false);
                         cancelSvgWire();
                         if (e.shiftKey || e.metaKey || e.ctrlKey) { toggleStripSel(s.id); return; }
                         // Selecting is the whole gesture now: the panel follows
                         // the selection, so there is nothing left to toggle. It
                         // used to toggle, which meant clicking the strip you
                         // were working on closed its own readout.
                         selectStrip(s.id);
                       }}>
                      {flowPosition ? <span className="la-wire-n la-flow-n"
                            data-testid={`flow-n-${s.id}`}
                            style={{ flexShrink: 0, cursor: 'grab', color: isBatchSel ? 'var(--accent)' : undefined }}>
                        {flowPosition}
                      </span> : null}
                      <InlineRename value={partName} onCommit={n => renameStrip(s.id, n)}
                                    className="layer-name" showButton={isSel} style={{ cursor: 'pointer', flex: 1, minWidth: installerSetup ? '5rem' : 0, color: 'var(--strip-name-ink, var(--part-tint))' }}/>
                      {s.reversed && <span className="la-strip-rev">REV</span>}
                      {installerSetup && <span className="la-installer-strip-summary">
                        {routePins.length ? pinLabel : 'Choose a pin'} · {s.pixelCount.toLocaleString('en-US')} LEDs
                      </span>}
                      <span className={installerSetup ? 'la-installer-strip-actions' : 'la-strip-pin-action'}>
                        <button type="button" className="la-strip-pin-button"
                                aria-label={`Change pin for ${partName}`}
                                title={layerSharesPin ? 'Change output for this SVG layer' : `Change pin for ${partName}`}
                                data-testid={sideView ? `strip-wire-${s.id}` : undefined}
                                onClick={event => {
                                  event.stopPropagation();
                                  if (patternPicker) closePatternPicker(false);
                                  setGpioError('');
                                  selectStrip(s.id);
                                  setPanelStripId(s.id);
                                  setPinEditStripId(s.id);
                                }}>
                          <span>{installerSetup ? 'Change pin' : pinLabel}</span>
                          <ChevronDownIcon/>
                        </button>
                        {installerSetup && <a className="la-installer-count-link" href={countRoute} onClick={event => event.stopPropagation()}>Count LEDs</a>}
                      </span>
                      {!installerSetup && stripTargets.length === 0 && <span className="la-section-pattern-unavailable">Pattern target unavailable</span>}
                      {!installerSetup && stripTargets.map(target => {
                        const patternId = target.look?.patternId || 'aurora';
                        const patternName = REAL_PATTERNS.find(pattern => pattern.id === patternId)?.label || patternId;
                        const sideTarget = Boolean(target.mirroredSides) || Boolean(symmetry?.sides.some(side => side.id === target.id));
                        return <button key={target.id} type="button" className="la-section-pattern-action"
                                       title={sideTarget ? `Change the pattern for ${target.label}: ${patternName}` : `Change ${partName} pattern: ${patternName}`}
                                       data-testid="layout-section-pattern-action" data-target-id={target.id}
                                       aria-label={sideTarget ? `Change pattern for ${partName}, ${target.label}` : `Change pattern for ${partName}`}
                                       ref={element => {
                                         if (element) patternTriggerRefs.current.set(target.id, element);
                                         else patternTriggerRefs.current.delete(target.id);
                                       }}
                                       aria-haspopup="dialog"
                                       aria-expanded={patternPicker?.targetId === target.id}
                                       onClick={event => {
                                         event.stopPropagation();
                                         if (patternPicker?.targetId === target.id) {
                                           closePatternPicker();
                                           return;
                                         }
                                         selectStrip(s.id);
                                         patternIntent.current += 1;
                                         setPatternCardStatus('');
                                         setPatternPicker({ targetId: target.id, stripId: s.id });
                                       }}>
                          {/* A side's pattern: the side heading already says whose. */}
                          {sideTarget ? ''
                            : stripTargets.length > 1 || target.sharedGeometryCount > 1 ? `${target.label}${target.sharedGeometryCount > 1 ? ' · shared section' : ''}: ` : ''}{patternName} <span aria-hidden="true">→</span>
                        </button>;
                      })}
                      {svgLayerId && run && <button type="button" className="la-svg-strip-flip"
                                data-testid="layout-svg-strip-flip"
                                aria-label={`Flip ${partName} direction`}
                                title={isSplit ? 'Set each physical run’s direction in Advanced wiring' : 'Swap IN and OUT'}
                                aria-pressed={run.physicalDirection === 'source-reverse'}
                                disabled={isSplit || run.directionPolicy === 'fixed'}
                                onClick={event => {
                                  event.stopPropagation();
                                  if (patternPicker) closePatternPicker(false);
                                  cancelSvgWire();
                                  selectStrip(s.id);
                                  toggleRunDirection(run);
                                }}>
                        <svg viewBox="0 0 24 24" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M4 8h15m-4-4 4 4-4 4m5 4H5m4-4-4 4 4 4"/>
                        </svg>
                      </button>}
                      {/* Keep the visibility action on the row's outside edge. */}
                      {!installerSetup && <button className={`la-strip-row-eye${hidden[s.id] ? ' is-hidden' : ''}`}
                              aria-label={hidden[s.id] ? `Show ${s.name}` : `Hide ${s.name}`}
                              data-caption={hidden[s.id] ? 'Show this strip on the canvas' : 'Hide this strip on the canvas'}
                              onClick={event => {
                                event.stopPropagation();
                                setHidden(h => ({ ...h, [s.id]: !h[s.id] }));
                              }}>
                        {hidden[s.id] ? <EyeOffIcon/> : <EyeIcon/>}
                      </button>}
                    </div>
                    {patternPicker?.stripId === s.id && (() => {
                      const target = sectionTargets.find(item => item.id === patternPicker.targetId);
                      return <LayoutPatternGallery stripName={partName}
                        currentPatternId={target?.look?.patternId || 'aurora'}
                        previewSegment={patternPreviewSegments[0]}
                        onChoose={choosePattern} onClose={closePatternPicker}
                        cardStatus={patternCardStatus}/>;
                    })()}
                    {isOpen && (
                      <div className={`la-strip-detail la-strip-inspector${connectedFamily ? ' lw-connected-editor-shell' : ''}`}
                           data-testid={connectedFamily ? 'connected-section-editor' : undefined}
                           data-family-id={connectedFamily?.id}
                           role="region"
                           aria-label={connectedFamily ? `${partName} settings` : `${s.name} layout settings`}
                           onClick={e => e.stopPropagation()}>
                        <div className="la-strip-settings-head">
                          <SelectedDataRoute
                            stripId={s.id} compiledWiring={compiledWiring}
                            groupPin={!sideView && !singleFamilyOutput(groupedStrips, linkedStrips) ? output.pin : undefined}/>
                          <div className="la-strip-count-detail">
                            <span>LEDs</span>
                            {/* A direct count correction is a physical edit: the layout reducer
                                reopens locked wiring, clears verification, and reconciles its run.
                                Connected sections still use their separate locked-family guard. */}
                            <StripCountControl key={s.id} strip={connectedFamily ? { ...s, name: partName } : s} disabled={Boolean(connectedFamily) && wiring.locked}
                              max={LED_COUNT_MAX} onCommit={count => {
                                if (connectedFamily) {
                                  const result = correctConnectedSectionCount(s.id, count);
                                  setConnectedError(result.ok ? '' : result.error);
                                } else setStripLedCount(s.id, count);
                              }}/>
                          </div>
                        </div>
                        <div className={`la-strip-wiring-tools${connectedFamily ? ' la-part-wiring-tools' : ''}`}
                             role="group" aria-label={`Wiring for ${partName}`}>
                          {connectedFamily && connectedStatus.ok && <div className="lw-connected-child selected" data-testid="connected-child" data-section-id={s.id}>
                            <label><span>Part length · m</span>
                              <input type="number" min="0.001" step="0.001" inputMode="decimal"
                                     key={`${s.id}:${s.pixelCount}:${selectedDensity}`}
                                     defaultValue={formatMetersValue(s.pixelCount / selectedDensity)}
                                     aria-label={`${partName} length in metres`}
                                     disabled={wiring.locked}
                                     onBlur={event => {
                                       const metres = Number(event.target.value);
                                       if (Number.isFinite(metres) && metres > 0) {
                                         const result = correctConnectedSectionCount(s.id, Math.max(1, Math.round(metres * selectedDensity)));
                                         setConnectedError(result.ok ? '' : result.error);
                                       }
                                     }}
                                     onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>
                            </label>
                          </div>}
                          <label className="la-strip-pin-field">
                            <span>{layerSharesPin ? 'Layer output' : isSplit ? 'First run pin' : 'Change pin'}</span>
                            <span className="la-gpio-wrap">
                              <select ref={pinEditor} className="la-gpio-select"
                                      aria-label={connectedFamily ? `${partName} GPIO override` : 'GPIO output'}
                                      aria-describedby={pinEditLocked || pinChoiceProblem ? `strip-pin-help-${s.id}` : undefined}
                                      value={stripPin} disabled={pinEditLocked}
                                      onChange={event => assignStripGpio(s.id, Number(event.target.value))}>
                                <GpioOptions choices={stripPinChoices} />
                              </select>
                            </span>
                          </label>
                          {!connectedFamily && !isSplit && !pinEditLocked && outputForStrip(s.id)?.id && (
                            <PinTestButton outputId={outputForStrip(s.id).id} chosenPin={stripPin} cardHost={cardHost}/>
                          )}
                          {!installerSetup && <a className="btn la-strip-count-action" href={countRoute}>Count LEDs</a>}
                          {(pinEditLocked || pinChoiceProblem) && <p className="la-strip-pin-help" id={`strip-pin-help-${s.id}`}>
                            {pinEditLocked ? (wiring.locked ? 'Unlock wiring in Test & Install to change this part.' : 'Fix or detach the sections to change this pin.') : pinChoiceProblem}
                          </p>}
                          {gpioError && <p className="la-gpio-error" role="alert">{gpioError}</p>}
                        </div>
                        {/* The keyboard route for what dragging does: which side
                            this strip plays with, and its place in that side. */}
                        {symmetry && (() => {
                          const currentSideId = dropSideId;
                          const reason = sideBlockReason(s);
                          const moveTo = sideId => {
                            if (sideId === currentSideId) return;
                            moveStripsToSide([s.id], sideId);
                            window.requestAnimationFrame(() => (document.querySelector(
                              `[data-testid="side-choice-${s.id}-select"]`) || document.querySelector(
                              `[data-testid="side-choice-${s.id}-${sideId || 'own'}"]`))?.focus());
                          };
                          const orderButtons = currentSideId && sideStripIds.length > 1 && <div className="la-side-order">
                            <button type="button" className="btn" disabled={flowPosition <= 1}
                                    aria-label={`Move ${partName} up in ${group.side.label}`}
                                    onClick={() => stepStripInSide(s.id, currentSideId, -1)}>Move up</button>
                            <button type="button" className="btn" disabled={flowPosition >= sideStripIds.length}
                                    aria-label={`Move ${partName} down in ${group.side.label}`}
                                    onClick={() => stepStripInSide(s.id, currentSideId, 1)}>Move down</button>
                          </div>;
                          // Three or more sides: one line, one select. With two sides the
                          // three buttons stay exactly as they were.
                          if (symmetry.sides.length > 2) {
                            const selectId = `side-select-${s.id}`;
                            return <div className="la-side-choice is-line" data-testid={`side-choice-${s.id}`}>
                              <label className="la-side-choice-k" htmlFor={selectId}>Plays with</label>
                              <select id={selectId} className="la-side-select" data-testid={`side-choice-${s.id}-select`}
                                      aria-label={`${partName} plays with`} title={reason || undefined}
                                      value={currentSideId || ''}
                                      onChange={event => moveTo(event.target.value || null)}>
                                {symmetry.sides.map(side => (
                                  <option key={side.id} value={side.id} disabled={Boolean(reason) && currentSideId !== side.id}>{side.label}</option>
                                ))}
                                <option value="">On its own</option>
                              </select>
                              {orderButtons}
                            </div>;
                          }
                          return <div className="la-side-choice" role="group" aria-label={`Where ${partName} plays`}
                                      data-testid={`side-choice-${s.id}`}>
                            <span className="la-side-choice-k">{partName} plays</span>
                            <div className="la-side-choice-options">
                              {symmetry.sides.map((side, index) => (
                                <button key={side.id} type="button" className="btn"
                                        style={{ '--side-tint': sideTint(index) }}
                                        aria-pressed={currentSideId === side.id}
                                        data-testid={`side-choice-${s.id}-${side.id}`}
                                        disabled={Boolean(reason) && currentSideId !== side.id}
                                        title={reason || undefined}
                                        onClick={() => moveTo(side.id)}>
                                  With {side.label.charAt(0).toLowerCase()}{side.label.slice(1)}
                                </button>
                              ))}
                              <button type="button" className="btn"
                                      aria-pressed={!currentSideId}
                                      data-testid={`side-choice-${s.id}-own`}
                                      onClick={() => moveTo(null)}>On its own</button>
                            </div>
                            {orderButtons}
                          </div>;
                        })()}
                        {stripTargets.map(target => {
                          const patternId = target.look?.patternId || 'aurora';
                          const patternName = REAL_PATTERNS.find(pattern => pattern.id === patternId)?.label || patternId;
                          const sideTarget = Boolean(target.mirroredSides) || Boolean(symmetry?.sides.some(side => side.id === target.id));
                          const targetName = stripTargets.length > 1 || sideTarget ? target.label : partName;
                          const shared = target.sharedGeometryCount > 1 && !sideTarget;
                          return <div className="la-pattern-details" key={target.id}>
                            {(stripTargets.length > 1 || sideTarget || shared) &&
                              <span>{targetName} · {patternName}{shared ? ' · shared section' : ''}</span>}
                            <button type="button" className="btn" data-testid="edit-pattern-details"
                                    data-target-id={target.id}
                                    aria-label={`Edit pattern details for ${targetName}`}
                                    onClick={() => onChangePattern({ targetId: target.id, stripId: s.id })}>
                              Edit in Patterns
                            </button>
                          </div>;
                        })}
                        {connectedFamily && (!connectedStatus.ok || connectedError) &&
                          <section className="lw-connected-editor-frame">
                            {!connectedStatus.ok && <div className="lw-connected-error" role="alert" data-testid={`section-family-error-${connectedFamily.id}`}>
                              <span>{connectedStatus.error}</span>
                              <button type="button" className="btn" onClick={() => detachSectionFamily(connectedFamily.id)}>Detach sections</button>
                            </div>}
                            {connectedError && <div className="lw-connected-error" role="alert">{connectedError}</div>}
                          </section>}
                        {/* Count, scale and wiring stay directly editable. */}
                        {!connectedFamily && <>
                        <div className="lw-sel-grid">
                          <div className="la-strip-physical-field lw-sel-wide la-strip-length-field">
                            <span className="la-strip-length-label">Length</span>
                            <div className="la-size-ctrl">
                              <button type="button" className="btn" aria-label="Make strip smaller"
                                      title="Shrink 10%"
                                      disabled={!!connectedFamily}
                                      onClick={() => scaleStrip(s.id, 0.9)}>−</button>
                              <label className="la-size-readout" data-testid="strip-size-readout">
                                <input type="number" min="0.001" step="0.001"
                                       key={`${s.id}:${s.svgLength}:${pxPerMm}`}
                                       defaultValue={formatMetersValue(stripMeters(
                                         (Number.isFinite(s.svgLength) && s.svgLength > 0)
                                           ? s.svgLength
                                           : svgPathLength(s.pathData),
                                         pxPerMm))}
                                       aria-label="Strip length in metres"
                                       disabled={!!connectedFamily}
                                       inputMode="decimal"
                                       onFocus={e => e.target.select()}
                                       onBlur={e => {
                                         const value = Number(e.target.value);
                                         if (Number.isFinite(value) && value > 0) setStripPhysical(s.id, { lengthM: value });
                                       }}
                                       onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}/>
                                <span>m</span>
                              </label>
                              <button type="button" className="btn" aria-label="Make strip bigger"
                                      title="Grow 10%"
                                      disabled={!!connectedFamily}
                                      onClick={() => scaleStrip(s.id, 1 / 0.9)}>+</button>
                            </div>
                          </div>
                          <div className="la-strip-physical-field lw-sel-wide la-density-row">
                            <span className="la-density-unit">LEDs/m</span>
                            <div className="la-strip-density" data-testid="strip-density-control"
                                 role="group" aria-label={`${s.name} reel density`}>
                              {densityChoices.map(d => (
                                <button key={d} type="button"
                                        className={`btn${selectedDensity === d ? ' is-selected' : ''}`}
                                        aria-label={`${d} LEDs/m`}
                                        aria-pressed={selectedDensity === d}
                                        disabled={!!connectedFamily}
                                        data-caption={`Cut from a ${d} LEDs per metre reel`}
                                        title={`${d} LEDs per metre`}
                                        onClick={() => setStripPhysical(s.id, { ledsPerM: d })}>
                                  {d}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div className="la-strip-connection">
                          {run && <button className="btn" aria-label={`Reverse data direction of ${s.name}`}
                                  title={isSplit
                                    ? 'Strip is split into multiple runs — set direction per run in Advanced wiring'
                                    : 'Reverse which end of this strip the data cable enters'}
                                  aria-pressed={run.physicalDirection === 'source-reverse'}
                                  disabled={isSplit || run.directionPolicy === 'fixed'}
                                  onClick={() => toggleRunDirection(run)}>Reverse data</button>}
                          {stripRuns.get(s.id) && <button className={`btn${firstLedPicker?.stripId === s.id ? ' active' : ''}`}
                                  aria-label={firstLedPicker?.stripId === s.id ? 'Cancel first LED selection' : 'Set first LED'}
                                  onClick={() => {
                                    if (firstLedPicker?.stripId !== s.id) onBeginFirstLedPicker(s.id);
                                    else onCancelFirstLedPicker();
                                  }}>
                            {firstLedPicker?.stripId === s.id ? 'Cancel first light' : 'Set first light'}
                          </button>}
                        </div>
                        {isSplit && <section className="la-divide-panel la-run-separation" aria-label={`Separate ${s.name} at existing runs`}>
                          <strong>Separate at existing run boundaries</strong>
                          <p>GPIO, LED addresses and data direction stay the same.</p>
                          {runSeparation?.ok ? <ul>
                            {runSeparation.runs.map((physicalRun, index) => {
                              const output = wiring.outputs.find(item => item.runIds.includes(physicalRun.id));
                              return <li key={physicalRun.id}>{s.name} {index + 1}: GPIO {output?.pin ?? 'unassigned'} · {runSeparation.counts[index]} LEDs</li>;
                            })}
                          </ul> : <p role="alert">{runSeparation?.error}</p>}
                          {runSeparationGroup && <p role="alert">{runSeparationGroup.name || 'This group'} renders as one card section. Ungroup it before choosing separate patterns.</p>}
                          <p>Each new section inherits the strip’s pattern settings and scene assignments.</p>
                          {separationMappingIssue && <p role="status">{separationMappingIssue}</p>}
                          {separationChangesRanges && <p>Patterns will render separately on the new sections. Preview how they move before installing.</p>}
                          <div className="la-run-separation-actions">
                            <button type="button" className="btn primary" data-testid={`separate-runs-${s.id}`}
                                    disabled={!runSeparation?.ok || !!runSeparationGroup || !!separationMappingIssue}
                                    onClick={() => {
                                      const result = separateExistingRuns(s.id);
                                      setRunSeparationError(result?.ok ? '' : result?.error || 'The sections could not be separated.');
                                      if (result?.ok && separationChangesRanges) enableLightPreview();
                                    }}>{separationChangesRanges ? 'Separate and preview' : `Separate into ${runSeparation?.counts?.length || 0} sections`}</button>
                            <a className="btn btn-ghost" href="#screen=pattern">Open Patterns</a>
                          </div>
                          {runSeparationError && <p role="alert">{runSeparationError}</p>}
                          {layoutHistoryError && <p role="alert">{layoutHistoryError}</p>}
                        </section>}
                        <div className="la-divide-disclosure"
                             onKeyDown={event => {
                               if (event.key !== 'Escape' || !divideOpen) return;
                               event.stopPropagation();
                               setDivideOpen(false);
                               divideTriggerRef.current?.focus();
                             }}>
                          <div className="la-divide-head">
                            <button type="button" className="btn la-divide-toggle"
                                    ref={divideTriggerRef}
                                    data-testid={`divide-toggle-${s.id}`}
                                    aria-label={`Divide ${s.name} into sections`}
                                    aria-expanded={divideOpen}
                                    aria-controls={`divide-panel-${s.id}`}
                                    onClick={() => setDivideOpen(open => !open)}>
                              <span>Divide into sections</span>
                              {divideOpen ? <ChevronDownIcon/> : <ChevronRightIcon/>}
                            </button>
                            {stripMenu}
                          </div>
                            {divideOpen && <div className="la-divide-stepper" role="group" aria-label="Section count tuning">
                              <button type="button" className="btn" aria-label="Fewer sections"
                                      disabled={!!divideBlockedReason(s, isSplit) || (divideSectionsValid && divideSectionsValue <= 2)}
                                      onClick={() => setDivideSections(prev => ({ ...prev, [s.id]: String(Math.max(2, (divideSectionsValue || 2) - 1)) }))}>−</button>
                              <input type="number" inputMode="numeric" step={1} min={2} max={divideCap}
                                    id={`divide-sections-${s.id}`}
                                    className="la-divide-sections"
                                    data-testid={`divide-sections-${s.id}`}
                                    aria-label={`Number of sections to divide ${s.name} into`}
                                    aria-invalid={!divideSectionsValid}
                                    aria-describedby={`divide-sections-error-${s.id}`}
                                    value={divideSectionsDraft}
                                    disabled={!!divideBlockedReason(s, isSplit)}
                                    onChange={event => setDivideSections(prev => ({ ...prev, [s.id]: event.target.value }))} />
                              <button type="button" className="btn" aria-label="More sections"
                                      disabled={!!divideBlockedReason(s, isSplit) || (divideSectionsValid && divideSectionsValue >= divideCap)}
                                      onClick={() => setDivideSections(prev => ({ ...prev, [s.id]: String(Math.min(divideCap, (divideSectionsValue || 2) + 1)) }))}>+</button>
                            </div>}
                          {divideOpen && <div id={`divide-panel-${s.id}`}
                               className="la-divide-panel" role="region"
                               aria-label={`Divide ${s.name} into sections`}>
                            {wiring.locked && !divideBlockedReason(s, isSplit) && <p data-testid="divide-unlock-notice">
                              Dividing reopens this verified layout for editing. Recheck it in Test &amp; Install before sending it to the card. The lights on the card stay unchanged.
                            </p>}
                            {divideBlockedReason(s, isSplit) && <p role="status">{divideBlockedReason(s, isSplit)}</p>}
                            {divideError && <p role="alert">{divideError}</p>}
                            <div className="la-divide-pair">
                              <span id={`divide-sections-error-${s.id}`}
                                    data-testid={`divide-error-${s.id}`}
                                    className="la-divide-error"
                                    hidden={divideSectionsValid}>
                                {divideSectionError}
                              </span>
                              {/* Editing one count balances its neighbour, so the
                                  strip total remains unchanged. */}
                              <div className="la-divide-counts" role="group" aria-label={`LEDs per section of ${s.name}`}>
                                {divideSectionsValid && divideCountsFor(s, divideSectionsValue).map((count, index) => (
                                  <input key={index} type="number" inputMode="numeric" min={1}
                                         className="la-divide-count"
                                         data-testid={`divide-count-${s.id}-${index + 1}`}
                                         aria-label={`Section ${index + 1} LEDs`}
                                         title={`Section ${index + 1} LEDs`}
                                         value={count}
                                         disabled={!!divideBlockedReason(s, isSplit)}
                                         onChange={event => setDivideCount(s, divideSectionsValue, index, event.target.value)} />
                                ))}
                              </div>
                              <button type="button" className="btn primary"
                                      data-testid={`divide-commit-${s.id}`}
                                      aria-label={divideSectionsValid
                                        ? `Divide ${s.name} into ${divideSectionsValue} sections`
                                        : `Divide ${s.name} into sections`}
                                      data-caption={divideDisabledReason
                                        || 'Divide into several sections, each with its own pattern'}
                                      title={divideDisabledReason
                                        || 'Divide into several sections, each with its own pattern'}
                                      disabled={!!divideDisabledReason}
                                      onClick={() => {
                                        if (!divideSectionsValid) return;
                                        setDivideError('');
                                        const divided = divideStripIntoSections(s.id, divideCountsFor(s, divideSectionsValue));
                                        if (divided) {
                                          setDivideOpen(false);
                                          divideTriggerRef.current?.focus();
                                        } else {
                                          setDivideError('This strip could not be divided. Check its path and runs in Advanced wiring, then try again.');
                                        }
                                      }}>
                                {divideSectionsValid ? `Divide into ${divideSectionsValue} sections` : 'Divide into sections'}
                              </button>
                            </div>
                          </div>}
                        </div>
                        </>}
                        {connectedFamily && <div className="la-part-actions" role="group" aria-label={`${partName} actions`}>
                          {run && <button type="button" className="btn" aria-label={`Flip playback direction of ${partName}`}
                                  title={wiring.locked ? 'Unlock wiring in Test & Install' : isSplit ? 'Set direction per run in Advanced wiring' : run.directionPolicy === 'fixed' ? 'This run has a fixed data direction' : 'Flip the effects in this part. Verify and save to apply on the card.'}
                                  aria-pressed={run.physicalDirection === 'source-reverse'}
                                  disabled={wiring.locked || isSplit || run.directionPolicy === 'fixed'}
                                  onClick={() => toggleRunDirection(run)}><PartActionIcon name="direction"/></button>}
                          {run && <button type="button" className="btn" aria-label={firstLedPicker?.stripId === s.id ? 'Cancel first LED selection' : `Set first LED of ${partName}`}
                                  title={firstLedPicker?.stripId === s.id ? 'Cancel first light' : 'Set first light'}
                                  onClick={() => firstLedPicker?.stripId === s.id ? onCancelFirstLedPicker() : onBeginFirstLedPicker(s.id)}><PartActionIcon name="first"/></button>}
                          <button type="button" className="btn" data-testid="connected-add-split"
                                  aria-label={`Add split inside ${partName}`}
                                  title={wiring.locked ? 'Unlock wiring in Test & Install' : s.pixelCount < 2 ? 'At least 2 LEDs are needed' : 'Add split inside this part'}
                                  disabled={wiring.locked || s.pixelCount < 2}
                                  onClick={() => {
                                    const result = addConnectedSplit(s.id);
                                    setConnectedError(result.ok ? '' : result.error);
                                  }}><PartActionIcon name="split"/></button>
                          {nextConnectedMember && <button type="button" className="btn" data-testid="connected-merge"
                                  aria-label={`Merge ${partName} with ${connectedPartDisplayName(nextConnectedMember, connectedFamily)}`}
                                  title={wiring.locked ? 'Unlock wiring in Test & Install' : (outputForStrip(nextConnectedMember.id)?.pin !== (outputForStrip(s.id)?.pin ?? 16)) ? 'Put both parts on the same GPIO to merge' : `Keep ${partName}'s pattern and name`}
                                  disabled={wiring.locked || (outputForStrip(nextConnectedMember.id)?.pin !== (outputForStrip(s.id)?.pin ?? 16))}
                                  onClick={() => {
                                    const result = mergeConnectedSection(s.id);
                                    setConnectedError(result.ok ? '' : result.error);
                                  }}><PartActionIcon name="merge"/></button>}
                          <button type="button" className="btn" aria-label={`Flip path direction of ${partName}`}
                                  title="Merge parts before flipping the whole path"
                                  disabled onClick={() => reverseStrip(s.id)}><PartActionIcon name="flip"/></button>
                          <button type="button" className="btn" aria-label={`Edit reflection points of ${partName}`}
                                  ref={element => {
                                    if (element) kaleidoscopeTriggerRefs.current.set(s.id, element);
                                    else kaleidoscopeTriggerRefs.current.delete(s.id);
                                  }}
                                  disabled={s.pixelCount < 2}
                                  title={s.pixelCount < 2 ? 'At least 2 LEDs are needed' : 'Edit Kaleidoscope reflection points'}
                                  onClick={() => onToggleKaleidoscope(s.id)}><PartActionIcon name="reflect"/></button>
                          <button type="button" className="btn" aria-label={`Duplicate ${partName} as a separate strip`}
                                  title="Duplicate as a separate strip"
                                  onClick={() => duplicateStrip(s.id)}><PartActionIcon name="duplicate"/></button>
                          <button type="button" className="btn danger" aria-label={`Remove ${partName}`}
                                  title="Merge this connected part first" disabled
                                  onClick={() => removeStrip(s.id)}><PartActionIcon name="remove"/></button>
                        </div>}
                        {firstLedError?.stripId === s.id && (
                          <div className="la-gpio-error" role="alert">{firstLedError.message}</div>
                        )}
                        {kaleidoscopeEditor?.stripId === s.id && reflectionEditorPoints(s).length > 0 && (() => {
                          const points = reflectionEditorPoints(s);
                          const mapping = s.kaleidoscope || { pointCount: 1, startLed: points[0] };
                          return (
                            <section className="la-kaleidoscope-panel" aria-label="Kaleidoscope reflection points">
                              <div className="la-kaleidoscope-head">
                                <strong>Kaleidoscope</strong>
                                <span data-testid="kaleidoscope-summary">
                                  {mapping.pointCount} point{mapping.pointCount === 1 ? '' : 's'} · start LED {mapping.startLed + 1}
                                </span>
                              </div>
                              <div className="la-kaleidoscope-stepper la-kaleidoscope-count"
                                   role="group" aria-label="Reflection point count">
                                <button type="button" className="btn"
                                        aria-label="Decrease reflection point count"
                                        disabled={mapping.pointCount <= 2}
                                        onClick={() => onChangeKaleidoscopeCount(s.id, mapping.pointCount - 1)}>←</button>
                                <span className="btn la-stepper-value" aria-live="polite"
                                      data-testid="kaleidoscope-count-value">
                                  {mapping.pointCount} point{mapping.pointCount === 1 ? '' : 's'}
                                </span>
                                <button type="button" className="btn"
                                        aria-label="Increase reflection point count"
                                        disabled={mapping.pointCount >= s.pixelCount}
                                        onClick={() => onChangeKaleidoscopeCount(s.id, mapping.pointCount + 1)}>→</button>
                              </div>
                              {points.length === 1 && <p className="hint">Two points are needed for reflection. Add a point or remove the remaining point to use symmetry.</p>}
                              <div className="la-kaleidoscope-start" role="group" aria-label="Starting reflection point">
                                <button className="btn" aria-label="Move all reflection points backward one LED"
                                        onClick={() => onNudgeKaleidoscopeSet(s.id, -1)}>←</button>
                                <button className={`btn${kaleidoscopeEditor.mode === 'pick' ? ' active' : ''}`}
                                        aria-label="Pick starting reflection point on canvas"
                                        onClick={() => onPickKaleidoscopeStart(s.id)}>
                                  {kaleidoscopeEditor.mode === 'pick' ? 'Pick a light…' : `Start LED ${mapping.startLed + 1}`}
                                </button>
                                <button className="btn" aria-label="Move all reflection points forward one LED"
                                        onClick={() => onNudgeKaleidoscopeSet(s.id, 1)}>→</button>
                              </div>
                              <button type="button" className="btn la-kaleidoscope-disclosure"
                                      aria-label="Fine-tune LEDs"
                                      aria-expanded={Boolean(fineTuneOpenByStrip[s.id])}
                                      onClick={() => setFineTuneOpenByStrip(current => ({ ...current, [s.id]: !current[s.id] }))}>
                                Fine-tune LEDs {fineTuneOpenByStrip[s.id] ? '▴' : '▾'}
                              </button>
                              {!fineTuneOpenByStrip[s.id] && kaleidoscopeEditor.mode === 'fine' && (
                                <div className="la-kaleidoscope-head" role="group" aria-label="Selected reflection point">
                                  <span>Point {kaleidoscopeEditor.selectedPointIndex + 1} · LED {points[kaleidoscopeEditor.selectedPointIndex] + 1}</span>
                                  <button type="button" className="btn" onClick={() => onRemoveKaleidoscopePoint(s.id, kaleidoscopeEditor.selectedPointIndex)}>Remove point</button>
                                </div>
                              )}
                              {fineTuneOpenByStrip[s.id] && <div className="la-kaleidoscope-points" role="list" aria-label="Reflection points">
                                {points.map((ledIndex, pointIndex) => (
                                  <span key={pointIndex} role="listitem" className={`la-kaleidoscope-stepper${kaleidoscopeEditor.selectedPointIndex === pointIndex ? ' has-remove' : ''}`}>
                                    <button type="button" className="btn"
                                            aria-label={`Move reflection point ${pointIndex + 1} backward one LED`}
                                            onClick={() => {
                                              onSelectKaleidoscopePoint(s.id, pointIndex);
                                              onNudgeKaleidoscopePoint(s.id, pointIndex, -1);
                                            }}>←</button>
                                    <button type="button" className={`btn${kaleidoscopeEditor.selectedPointIndex === pointIndex ? ' active' : ''}`}
                                            aria-label={`Fine-tune reflection point ${pointIndex + 1}`}
                                            onClick={() => onSelectKaleidoscopePoint(s.id, pointIndex)}>
                                      {pointIndex + 1}: LED {ledIndex + 1}
                                    </button>
                                    <button type="button" className="btn"
                                            aria-label={`Move reflection point ${pointIndex + 1} forward one LED`}
                                            onClick={() => {
                                              onSelectKaleidoscopePoint(s.id, pointIndex);
                                              onNudgeKaleidoscopePoint(s.id, pointIndex, 1);
                                            }}>→</button>
                                    {kaleidoscopeEditor.selectedPointIndex === pointIndex && <button type="button" className="btn la-reflection-remove"
                                      onClick={() => onRemoveKaleidoscopePoint(s.id, pointIndex)}>Remove point</button>}
                                  </span>
                                ))}
                              </div>}
                              {kaleidoscopeResetNotices?.[s.id]?.length > 0 && (
                                <div className="hint">Count changed; reset point {kaleidoscopeResetNotices[s.id].map(i => i + 1).join(', ')}.</div>
                              )}
                              {kaleidoscopeEditor.error && <div className="la-gpio-error" role="alert">{kaleidoscopeEditor.error}</div>}
                              <div className="la-kaleidoscope-footer" role="group" aria-label="Kaleidoscope preview and save">
                                {kaleidoscopeCalibration?.message && (
                                  <span className={`la-kaleidoscope-status${kaleidoscopeCalibration.physicalDelivered ? ' is-live' : ''}`} role="status">
                                    <span className="la-kaleidoscope-status-dot" aria-hidden="true"/>
                                    {kaleidoscopeCalibration.message}
                                  </span>
                                )}
                                <span className="la-kaleidoscope-footer-actions">
                                  {kaleidoscopeCalibration?.active && !kaleidoscopeCalibration.physicalDelivered && (
                                    <button type="button" className="btn la-kaleidoscope-footer-button"
                                      aria-label="Connect card for live preview"
                                      title="Connect card for live preview"
                                      onClick={() => {
                                        if (onOpenConnectionCenter) onOpenConnectionCenter();
                                        else onConnectCard?.();
                                      }}>
                                      Connect
                                    </button>
                                  )}
                                  <button type="button" className="btn primary la-kaleidoscope-footer-button"
                                    aria-label="Save and close Kaleidoscope"
                                    onClick={() => {
                                      setFineTuneOpenByStrip(current => ({ ...current, [s.id]: false }));
                                      onCloseKaleidoscope();
                                      window.requestAnimationFrame(() => kaleidoscopeTriggerRefs.current.get(s.id)?.closest('details')?.querySelector('summary')?.focus());
                                    }}>
                                    Save &amp; close
                                  </button>
                                </span>
                              </div>
                            </section>
                          );
                        })()}
                        {usbLedConnected && (
                          <div className="hint" style={{ color: s.pixelCount > usbLedMaxPixels ? 'var(--accent)' : 'var(--text-faint)' }}>
                            USB direct cap {usbLedMaxPixels} LEDs.
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
                  })}
                  {group.kind === 'side' && groupedStrips.length > 1 && (
                    <p className="la-side-foot">{flowSentence(groupedStrips.map(strip =>
                      connectedPartDisplayName(strip, connectedFamilyForStrip(sectionFamilies, strip.id))))}</p>
                  )}
                </section>
                );
              })}
              {gpioGroups.length > 0 && <details className="la-mapping-details" data-testid="layout-mapping-details">
                {/* With sides on, the list no longer shows data wires, so the
                    wiring summary names them. */}
                <summary>{symmetry
                  ? `${physicalStripCount} ${physicalStripCount === 1 ? 'strip' : 'strips'} on ${gpioGroups.length} ${gpioGroups.length === 1 ? 'data wire' : 'data wires'}`
                  : 'Wiring details'}</summary>
                <div className="la-mapping-list">
                  {compiledWiring?.ok ? gpioGroups.flatMap(({ output }) => {
                    const compiledOutput = compiledWiring.outputs.find(item => item.id === output.id);
                    return compiledWiring.runs.filter(run => run.outputId === output.id && run.type === 'strip').map(run => {
                      const strip = stripById.get(run.source?.stripId);
                      if (!strip || !compiledOutput) return null;
                      const start = run.start - compiledOutput.start + 1;
                      return <div key={run.id}>{strip.name} · GPIO {output.pin} · LEDs {start}–{start + run.count - 1} · {run.reversed ? 'reverse' : 'forward'}</div>;
                    });
                  }) : <div>Wiring needs review before address ranges are available.</div>}
                </div>
              </details>}
            </div>}
            {legacyInspector && strips.length > 0 && <div className="la-strip-toolbar">
              <div className="la-total-leds" data-testid="layout-total-led-control"
                   title="Distributes the total by path length and uses the counts to set the drawing’s physical scale.">
                <div className="la-total-led-field" role="group" aria-label="Total LED count tuning">
                  <button type="button" className="btn" aria-label="One fewer total LED"
                          disabled={Number(totalLedDraft) <= strips.length}
                          onClick={() => changeTotalLedCount(String(Math.max(strips.length, Number(totalLedDraft || totalLeds) - 1)))}>−</button>
                  <input
                    type="number"
                    min={strips.length}
                    max={LED_COUNT_MAX}
                    step="1"
                    value={totalLedDraft}
                    aria-label="Total LEDs"
                    data-testid="layout-total-led-count"
                    inputMode="numeric"
                    onFocus={event => event.target.select()}
                    onChange={event => changeTotalLedCount(event.target.value)}/>
                  <span className="la-inline-unit" aria-hidden="true">Project LEDs</span>
                  <button type="button" className="btn" aria-label="One more total LED"
                          disabled={Number(totalLedDraft || totalLeds) >= LED_COUNT_MAX}
                          onClick={() => changeTotalLedCount(String(Number(totalLedDraft || totalLeds) + 1))}>+</button>
                </div>
                {totalLedError && (
                  <span role="alert" className="la-total-led-error" data-testid="layout-total-led-error">
                    {totalLedError}
                  </span>
                )}
              </div>
            </div>}
            {legacyInspector && (strips.length >= 2 || symmetry) && (
              <div ref={symmetryRef}>
                <SymmetryControl symmetry={symmetry} problems={symmetryProblems} guess={symmetryGuess}
                                 onChooseFold={chooseSymmetryFold}/>
              </div>
            )}
            {legacyInspector && strips.some(strip => strip.pixels?.length > 0) && (
              <PlacedLookControl strips={strips} hidden={hidden} symmetry={symmetry}
                                 compiledWiring={compiledWiring} artworkCentre={artworkCentre}/>
            )}
            {legacyInspector && strips.some(strip => strip.pixels?.length > 0) && (
              <LookDesignerControl strips={strips} hidden={hidden} symmetry={symmetry} artworkCentre={artworkCentre}/>
            )}
          </Fragment>
        )}

        {/* ── Empty state ── */}
        {!svgText && !error && !starterLayoutActive && strips.length === 0 && (
          <div className="la-empty">
            <svg width="44" height="44" viewBox="0 0 44 44" fill="none" stroke="currentColor" strokeWidth="1.4">
              <rect x="6" y="4" width="32" height="36" rx="3"/>
              <path d="M14 14h16M14 22h16M14 30h10"/>
              <path d="M28 28l8 8M32 28h4v4" strokeLinecap="round"/>
            </svg>
            <div style={{ fontSize: 13, color: 'var(--text-hi)' }}>Import an SVG to map LED strips</div>
            <div style={{ fontSize: 12, color: 'var(--text-faint)', lineHeight: 1.5 }}>
              Works with Illustrator CC, Inkscape,<br/>and any SVG with layer groups.<br/>Drag and drop onto the canvas.
            </div>
            <button className="cta" onClick={() => fileRef.current?.click()}>
              {TbIcon.import}Import SVG
            </button>
          </div>
        )}
      </>
  );
}
