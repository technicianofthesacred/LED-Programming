import { retainCardPhysicalVerification } from '../lib/cardVerificationRetention.js';
import { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo, useReducer } from 'react';
import { useWled } from '../hooks/useWled.js';
import { useUsbLed } from '../hooks/useUsbLed.js';
import { samplePath } from '../lib/mapper.js';
import { normalizeStripPixelCount, shouldRebuildStripPixels } from '../lib/stripPixels.js';
import {
  createDefaultProject,
  DEFAULT_SYM_SETTINGS,
  defaultStandaloneController,
  migrateProject,
  normalizeCardBinding,
  PROJECT_VERSION,
  resolveStartupProject,
  sidesMirroredPatternFields,
  symmetryLayoutFields,
  groupingsLayoutFields,
} from '../lib/projectModel.js';
import { defaultPortRoles, normalizePortRoles } from '../lib/portRoles.js';
import { easeCrossfade } from '../lib/motionSmoothing.js';
import { PATTERNS } from '../lib/patterns-library.js';
import { createDefaultPatchBoard, normalizePatchBoard } from '../lib/patchBoard.js';
import { compileWiring } from '../lib/wiringCompiler.js';
import { deriveSectionTargets, normalizeSectionVisualLook } from '../lib/sectionLookModel.js';
import { invalidateWiringVerification, makeDefaultWiring, migrateWiring, physicalChangeKindForCompatField, prepareWiringForPhysicalEdit, reconcileWiringToStrips, standaloneControllerPhysicalChangeKind, updateWiring as mutateWiring } from '../lib/wiringModel.js';
import {
  createLayoutState,
  createLayoutHistory,
  layoutReducer,
  layoutActions,
  makeLayoutSnapshot,
  applyLayoutSnapshot,
  LAYOUT_HISTORY_LIMIT,
} from './layoutReducer.js';
import { normalizeSymmetry, removeStripsFromSymmetry } from '../lib/pieceSymmetry.js';
import { groupingsForProject } from '../lib/groupings.js';
import { resolveRotaryInputAction, selectFreshUsbRotaryEvents } from '../lib/usbRotaryInput.js';
import {
  clearAutosaveQuarantine,
  createProjectLibraryRecord,
  deferAutosaveForSavedLibraryRestore,
  listProjectLibraryRecords,
  saveProjectLibraryRecord,
  quarantineAutosavePayload,
  readAutosaveQuarantine,
  readProjectLifecycleRecord,
  readPreferredStartupProject,
  readRestorableProjectJson,
  writeProjectLifecycleRecord,
  writeRestorableProjectJsonWithBackup,
} from '../lib/projectStorage.js';
import {
  createProjectLifecycle,
  hasUnsavedChanges,
  lifecycleForRestoredProject,
  lifecycleLabel,
  lifecycleRecordFromState,
  markEdited,
  markInstalled,
  markPersisted,
  repositoryPersistenceMarker,
  reverifyInstallation,
  replaceProjectLifecycle,
  replaceProjectSafely,
} from '../lib/projectLifecycle.js';
import { studioFingerprintForCard, studioFingerprintsForCard } from '../lib/cardCapabilityEvidence.js';
import { ensureLibraryRecordFor, rememberCardProject } from '../lib/cardProjectMemory.js';
import { saveAutosaveProjectSnapshot } from '../lib/projectAutosaveRepository.js';
import { applyExpressionScenesUpdate } from '../lib/sceneExpressionProject.js';
import { migrateRunSectionReferences } from '../lib/sectionRunConversion.js';
import { embedCustomPatterns, restoreEmbeddedCustomPatterns } from '../lib/embeddedCustomPatterns.js';
import {
  addDesignedLook, designedLooksProjectFields, normalizeDesignedLooks, removeDesignedLook,
  renameDesignedLook, replaceDesignedLook,
} from '../lib/designedLooks.js';

const LS_AUTOSAVE_KEY = 'lw_autosave_v3';
const LS_AUTOSAVE_BACKUP_KEY = 'lw_autosave_v3_backup';
const LS_AUTOSAVE_LEGACY_KEY = 'lw_autosave_v1';
const LS_LAYOUT_LEGACY_KEY = 'lw-layout-autosave';

const ProjectContext = createContext(null);

function restoreStripPixels(strips = []) {
  if (typeof document === 'undefined') return strips;
  return strips.map(strip => {
    if (!shouldRebuildStripPixels(strip)) return strip;
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('d', strip.pathData);
    let pixels = samplePath(pathEl, normalizeStripPixelCount(strip));
    if (strip.reversed) pixels = pixels.slice().reverse();
    const dx = strip.x || 0;
    const dy = strip.y || 0;
    if (dx || dy) pixels = pixels.map(pixel => ({ ...pixel, x: pixel.x + dx, y: pixel.y + dy }));
    return { ...strip, pixelCount: normalizeStripPixelCount(strip), pixels };
  });
}

// ── Layout slice reducer (state consolidation) ────────────────────────────
// The layout slice lives in a useReducer so undo/redo is a single snapshot
// stack shared across strip + patch-board edits. `_history` rides on the same
// state object; makeLayoutSnapshot ignores it (it picks named fields) and the
// undo/redo/reset handlers overwrite it explicitly.

// Rebuild a single strip's pixels when applying a snapshot (DOM-backed sampler).
function rebuildSnapshotStrip(strip) {
  const [rebuilt] = restoreStripPixels([strip]);
  return rebuilt;
}

function pushSnapshotStack(stack, snapshot) {
  const next = [...stack, snapshot];
  return next.length > LAYOUT_HISTORY_LIMIT ? next.slice(next.length - LAYOUT_HISTORY_LIMIT) : next;
}

function makeInitialLayoutState(layout) {
  return {
    ...createLayoutState({
      strips: layout.strips,
      starterPending: layout.starterPending,
      layers: layout.layers,
      layerGroups: layout.layerGroups,
      groupings: layout.groupings,
      symmetry: layout.symmetry,
      symmetryOfferDismissed: layout.symmetryOfferDismissed,
      sectionFamilies: layout.sectionFamilies,
      layerOrder: layout.layerOrder,
      editCounts: layout.editCounts,
      stripCountOverrides: layout.stripCountOverrides,
      stripDensities: layout.stripDensities,
      hidden: layout.hidden || {},
      projectWarnings: layout.projectWarnings || [],
      svgText: layout.svgText ?? null,
      viewBox: layout.viewBox || '0 0 640 400',
      density: layout.density,
      pxPerMm: layout.pxPerMm,
      patchBoard: normalizePatchBoard(layout.patchBoard, layout.strips),
    }),
    wiring: migrateWiring(layout.wiring, layout.strips, layout.patchBoard),
    _history: createLayoutHistory(),
  };
}

// Every path that installs a wiring next to its strips passes through here, so
// the plan can never leave a strip unaddressed or point at one that is gone.
const wholeWiring = (wiring, strips) => (
  wiring && typeof wiring === 'object' ? reconcileWiringToStrips(wiring, strips) : wiring
);
const sameWiring = (a, b) => a === b || (a && b && JSON.stringify(a) === JSON.stringify(b));

function layoutRootReducer(state, action) {
  const physicalChangeKinds = {
    'layout/addStrip': 'geometry',
    'layout/addStrips': 'geometry',
    'layout/removeStrip': 'geometry',
    'layout/removeStrips': 'geometry',
    'layout/reverseStrip': 'direction',
    'layout/duplicateStrip': 'geometry',
    'layout/mergeStrips': 'route',
    'layout/updateStrip': 'geometry',
    'layout/setStripOffset': 'geometry',
    'layout/setStripCountOverrides': 'led-count',
    'layout/setArtwork': 'geometry',
    'layout/deleteLayer': 'geometry',
    'layout/setDensity': 'led-count',
    'layout/setScale': 'geometry',
    'layout/calibrate': 'geometry',
    'layout/updatePatchBoard': 'route',
    'layout/replaceGeometry': 'geometry',
  };
  const physicalChangeKind = action.changeKind ||
    (action.type === 'compat/set' ? physicalChangeKindForCompatField(action.field) : physicalChangeKinds[action.type]);
  const boundary = prepareWiringForPhysicalEdit(state.wiring, { kind: physicalChangeKind, runIds: action.runIds });
  if (!boundary.ok) return state;
  const finishMutation = next => {
    const stripsChanged = next.strips !== state.strips;
    const boundaryWiring = stripsChanged
      ? reconcileWiringToStrips(boundary.wiring, next.strips)
      : boundary.wiring;
    // prepareWiringForPhysicalEdit hands back a fresh copy every time; only a
    // real change should make a new state.
    const withWiring = !sameWiring(boundaryWiring, state.wiring) ? { ...next, wiring: boundaryWiring } : next;
    const withBoardOnly = stripsChanged
      ? { ...withWiring, patchBoard: normalizePatchBoard(withWiring.patchBoard, withWiring.strips) }
      : withWiring;
    // Whatever path removed a strip (delete, merge, split, replace), its id
    // leaves its side here. A side left empty stays (the owner can refill it).
    const liveIds = new Set(withBoardOnly.strips.map(strip => strip.id));
    const withBoard = stripsChanged
      && (withBoardOnly.symmetry?.sides || []).some(side => side.stripIds.some(id => !liveIds.has(id)))
      ? { ...withBoardOnly, symmetry: normalizeSymmetry(withBoardOnly.symmetry, withBoardOnly.strips) }
      : withBoardOnly;
    return physicalChangeKind ? { ...withBoard, starterPending: false } : withBoard;
  };
  switch (action.type) {
    // Compat setter — mirrors a single useState field; never records history.
    case 'compat/set': {
      const current = state[action.field];
      const value = typeof action.value === 'function' ? action.value(current) : action.value;
      if (value === current) return state;
      return finishMutation({ ...state, [action.field]: value });
    }
    // Snapshot current state as one undo entry (called before a mutation).
    case 'layout/pushHistory':
      return {
        ...state,
        _history: { past: pushSnapshotStack(state._history.past, { ...makeLayoutSnapshot(state), wiring: state.wiring }), future: [] },
      };
    // Layer groupings edit with an explicit value (the useGroupings hook works
    // the new record out itself, because the panel's change callbacks have side
    // effects and must not run inside a reducer). One action is one undo step:
    // the snapshot is taken here, before the change, so Undo steps through
    // layers with every other layout edit. A value that saves the same as what
    // the project already holds does nothing and records nothing.
    case 'layout/updateGroupings': {
      const stored = groupingsForProject(action.value, state.strips) || null;
      const before = groupingsForProject(state.groupings, state.strips) || null;
      if (JSON.stringify(stored) === JSON.stringify(before)) return state;
      const next = { ...state, groupings: stored };
      return action.history === false
        ? next
        : {
          ...next,
          _history: { past: pushSnapshotStack(state._history.past, { ...makeLayoutSnapshot(state), wiring: state.wiring }), future: [] },
        };
    }
    // Patch-board edit (mutating callback over a normalized board copy).
    case 'layout/updatePatchBoard': {
      const board = normalizePatchBoard(state.patchBoard, state.strips);
      action.mutate(board);
      return finishMutation({ ...state, patchBoard: normalizePatchBoard(board, state.strips) });
    }
    case 'layout/setWiring':
      return { ...state, wiring: action.wiring };
    case 'layout/mapArtworkStrips': {
      const snapshot = { ...makeLayoutSnapshot(state), wiring: state.wiring };
      const next = {
        ...state,
        strips: action.strips,
        nextStripSeq: action.strips.reduce((sequence, strip) => {
          const match = /^strip-(\d+)$/.exec(strip.id);
          return match ? Math.max(sequence, Number(match[1]) + 1) : sequence;
        }, state.nextStripSeq),
        patchBoard: action.replace ? createDefaultPatchBoard(action.strips) : state.patchBoard,
        ...(action.replace ? { layerGroups: state.layerGroups.filter(group => group.type !== 'strip'), sectionFamilies: [], symmetry: null, groupings: null } : {}),
        starterPending: false,
      };
      return {
        ...finishMutation(next),
        wiring: wholeWiring(action.wiring, next.strips),
        // An import that wires itself is one step for Undo: the import already recorded it.
        _history: action.history === false ? state._history : { past: pushSnapshotStack(state._history.past, snapshot), future: [] },
      };
    }
    case 'layout/convertRunSections': {
      const result = action.result;
      const snapshot = { ...makeLayoutSnapshot(state), strips: state.strips, wiring: state.wiring, runConversion: {
        identityMap: result.identityMap, patchIdentityMap: result.patchIdentityMap,
      } };
      return {
        ...state,
        strips: result.strips, wiring: wholeWiring(result.wiring, result.strips), patchBoard: result.patchBoard,
        layerGroups: result.layerGroups, sectionFamilies: result.sectionFamilies,
        // Separating a strip retires its id; it leaves its side.
        symmetry: removeStripsFromSymmetry(state.symmetry || null, Object.keys(result.identityMap || {})),
        stripDensities: result.stripDensities, stripCountOverrides: result.stripCountOverrides,
        hidden: result.hidden, layerOrder: result.layerOrder,
        _history: { past: pushSnapshotStack(state._history.past, snapshot), future: [] },
      };
    }
    case 'layout/replaceGeometry': {
      const snapshot = { ...makeLayoutSnapshot(state), wiring: state.wiring };
      return {
        ...state,
        strips: action.strips,
        starterPending: false,
        hidden: {},
        editCounts: {},
        stripCountOverrides: {},
        stripDensities: {},
        layerGroups: [],
        groupings: null,
        symmetry: null,
        sectionFamilies: [],
        layerOrder: [],
        patchBoard: action.patchBoard,
        wiring: wholeWiring(action.wiring, action.strips),
        selection: { kind: 'none', ids: [], entries: [], name: '' },
        nextStripSeq: action.nextStripSeq,
        _history: {
          past: pushSnapshotStack(state._history.past, snapshot),
          future: [],
        },
      };
    }
    case 'layout/undo': {
      if (!state._history.past.length) return state;
      const past = state._history.past.slice();
      const snap = past.pop();
      const future = pushSnapshotStack(state._history.future, { ...makeLayoutSnapshot(state), wiring: state.wiring,
        ...(snap.runConversion ? { runConversion: snap.runConversion } : {}),
      });
      const applied = applyLayoutSnapshot(state, snap, rebuildSnapshotStrip);
      return { ...applied, wiring: wholeWiring(snap.wiring || state.wiring, applied.strips), _history: { past, future } };
    }
    case 'layout/redo': {
      if (!state._history.future.length) return state;
      const future = state._history.future.slice();
      const snap = future.pop();
      const past = pushSnapshotStack(state._history.past, { ...makeLayoutSnapshot(state), wiring: state.wiring,
        ...(snap.runConversion ? { runConversion: snap.runConversion } : {}),
      });
      const applied = applyLayoutSnapshot(state, snap, rebuildSnapshotStrip);
      return { ...applied, wiring: wholeWiring(snap.wiring || state.wiring, applied.strips), _history: { past, future } };
    }
    // Load a project: reset the slice AND clear history (not undoable back).
    case 'layout/reset': {
      const created = createLayoutState(action.init);
      return { ...created, wiring: wholeWiring(action.init.wiring, created.strips), _history: createLayoutHistory() };
    }
    // Selection + any structured layout action flow through the pure reducer
    // (selection actions never create undo entries).
    default:
      return finishMutation(layoutReducer(state, action));
  }
}

function projectLifecycleReducer(state, action) {
  if (action.type === 'edited') return markEdited(state);
  if (action.type === 'persisted') {
    if (Number.isSafeInteger(action.generation) && action.generation !== state.generation) return state;
    return markPersisted(state, action.destination, action.revision);
  }
  if (action.type === 'installed') return markInstalled(state, action.installation);
  if (action.type === 'reverified') return reverifyInstallation(state, action.evidence);
  if (action.type === 'replaced') return replaceProjectLifecycle(state);
  if (action.type === 'boot') return action.lifecycle;
  return state;
}

// ── Interpolate automation lane value at a given time ─────────────────────
export function sampleLane(lane, t) {
  const keys = lane.keys;
  if (!keys || keys.length === 0) return 0;
  if (t <= keys[0][0]) return keys[0][1];
  if (t >= keys[keys.length - 1][0]) return keys[keys.length - 1][1];
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const [t0, v0] = keys[i - 1];
      const [t1, v1] = keys[i];
      const f = (t - t0) / (t1 - t0);
      return v0 + (v1 - v0) * f;
    }
  }
  return 0;
}

// ── Resolve active pattern + blend from playhead ──────────────────────────
export function resolveTimelinePlayback(playhead, clips, transitions) {
  const track0Clips = clips.filter(c => (c.track ?? 0) === 0 && (!c.target || c.target === 'all'));
  const active = track0Clips.find(c => playhead >= c.start && playhead <= c.end) || null;
  const trans  = transitions.find(t => playhead >= t.start && playhead <= t.end) || null;

  const rawBlend = trans && trans.end > trans.start
    ? Math.max(0, Math.min(1, (playhead - trans.start) / (trans.end - trans.start)))
    : 0;
  const blend = trans ? easeCrossfade(rawBlend, trans.curve || 'linear') : 0;
  const nextClip = trans ? clips.find(c => c.id === trans.clipB && (!c.target || c.target === 'all')) : null;

  return {
    patternId:      active?.patternId || null,
    blendPatternId: nextClip?.patternId || null,
    blendAmount:    blend,
    transType:      trans?.type || null,
    transCurve:     trans?.curve || 'linear',
  };
}

export function resolveTimelineTargets(playhead, clips, strips = []) {
  const active = clips
    .filter(c => playhead >= c.start && playhead <= c.end)
    .sort((a, b) => (a.track ?? 0) - (b.track ?? 0) || a.start - b.start);
  const globalClip = active.find(c => (c.track ?? 0) === 0 || c.target === 'all') || null;
  const byStripId = {};
  for (const clip of active) {
    if (!clip.target || clip.target === 'all') continue;
    if (clip.target === 'strip-group' && clip.group) {
      for (const strip of strips) {
        if (strip.group === clip.group || strip.layerName === clip.group || strip.name === clip.group) {
          byStripId[strip.id] = clip.patternId;
        }
      }
      continue;
    }
    byStripId[clip.target] = clip.patternId;
  }
  return { globalClip, byStripId };
}

export function ProjectProvider({ children, repository = null, initialProjectEnvelope = null }) {
  const defaults = createDefaultProject();
  const projectSnapshotContributorsRef = useRef(new Set());
  const repositoryHeadRef = useRef(null);
  const repositoryQueueRef = useRef(Promise.resolve());
  const replacementFocusRef = useRef(null);
  const replacementResolutionRef = useRef(null);
  const keepEditingRef = useRef(null);
  const replacementDialogRef = useRef(null);
  const replacementBackdropRef = useRef(null);
  const [pendingReplacement, setPendingReplacement] = useState(null);

  const dismissReplacement = useCallback((replace) => {
    const resolve = replacementResolutionRef.current;
    replacementResolutionRef.current = null;
    setPendingReplacement(null);
    resolve?.(replace === true);
    window.requestAnimationFrame(() => replacementFocusRef.current?.focus?.());
  }, []);

  const requestReplacementConfirmation = useCallback(({ currentName, incomingName }) => {
    replacementResolutionRef.current?.(false);
    replacementFocusRef.current = document.activeElement;
    setPendingReplacement({
      currentName: String(currentName || 'Untitled Project'),
      incomingName: String(incomingName || 'Untitled Project'),
    });
    return new Promise(resolve => { replacementResolutionRef.current = resolve; });
  }, []);

  useEffect(() => {
    if (!pendingReplacement) return undefined;
    keepEditingRef.current?.focus();
    const backdrop = replacementBackdropRef.current;
    const background = [...(backdrop?.parentElement?.children || [])]
      .filter(element => element !== backdrop)
      .map(element => ({
        element,
        inert: element.inert,
        ariaHidden: element.getAttribute('aria-hidden'),
      }));
    for (const { element } of background) {
      element.inert = true;
      element.setAttribute('aria-hidden', 'true');
    }
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissReplacement(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [...(replacementDialogRef.current?.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) || [])].filter(element => !element.hidden);
      if (!controls.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && (document.activeElement === first || !replacementDialogRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !replacementDialogRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      for (const { element, inert, ariaHidden } of background) {
        element.inert = inert;
        if (ariaHidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', ariaHidden);
      }
    };
  }, [dismissReplacement, pendingReplacement]);

  useEffect(() => () => replacementResolutionRef.current?.(false), []);

  // ── Layout (single reducer over the whole slice; undo/redo is one shared
  //    snapshot stack across strip + patch-board edits) ────────────────────
  const [layout, dispatchLayout] = useReducer(layoutRootReducer, defaults.layout, makeInitialLayoutState);
  const [projectRevision,   setProjectRevision]   = useState(0);
  const [confirmedCardLook, setConfirmedCardLook] = useState(null);
  const projectLifecycleRef = useRef(null);
  if (!projectLifecycleRef.current) projectLifecycleRef.current = createProjectLifecycle();
  const [projectLifecycle, dispatchProjectLifecycleState] = useReducer(
    projectLifecycleReducer,
    projectLifecycleRef.current,
  );
  const dispatchProjectLifecycle = useCallback(action => {
    const next = projectLifecycleReducer(projectLifecycleRef.current, action);
    projectLifecycleRef.current = next;
    dispatchProjectLifecycleState(action);
    return next;
  }, []);
  const projectFingerprintRef = useRef('');
  const suppressNextLifecycleEditRef = useRef(true);

  // Live values read straight off the reducer state.
  const {
    strips,
    viewBox,
    svgText,
    hidden,
    projectWarnings,
    layers: layoutLayers,
    density: layoutDensity,
    pxPerMm: layoutPxPerMm,
    editCounts: layoutEditCounts,
    stripCountOverrides: layoutStripCountOverrides,
    stripDensities: layoutStripDensities,
    layerGroups: layoutLayerGroups,
    groupings: layoutGroupings,
    symmetry: layoutSymmetry,
    symmetryOfferDismissed: layoutSymmetryOfferDismissed,
    sectionFamilies,
    layerOrder: layoutLayerOrder,
    patchBoard,
    wiring,
    starterPending,
    selection,
  } = layout;

  // Compat setters — same signatures as the old useState setters (value or
  // updater fn) so every existing screen keeps compiling unchanged.
  const setLayoutField = useCallback((field, value) => dispatchLayout({ type: 'compat/set', field, value }), []);
  const setStrips            = useCallback(value => setLayoutField('strips', value), [setLayoutField]);
  const setViewBox           = useCallback(value => setLayoutField('viewBox', value), [setLayoutField]);
  const setSvgText           = useCallback(value => setLayoutField('svgText', value), [setLayoutField]);
  const setHidden            = useCallback(value => setLayoutField('hidden', value), [setLayoutField]);
  const setLayoutLayers      = useCallback(value => setLayoutField('layers', value), [setLayoutField]);
  const setLayoutDensity     = useCallback(value => setLayoutField('density', value), [setLayoutField]);
  const setLayoutPxPerMm     = useCallback(value => setLayoutField('pxPerMm', value), [setLayoutField]);
  const setLayoutEditCounts  = useCallback(value => setLayoutField('editCounts', value), [setLayoutField]);
  const setLayoutStripCountOverrides = useCallback(value => setLayoutField('stripCountOverrides', value), [setLayoutField]);
  const setLayoutStripDensities = useCallback(value => setLayoutField('stripDensities', value), [setLayoutField]);
  const setLayoutLayerGroups = useCallback(value => setLayoutField('layerGroups', value), [setLayoutField]);
  // Layer groupings: the raw record, or null when it carries no choice
  // (lib/groupings.js). Like the others this does NOT record history; the
  // useGroupings hook pushes history first, one step per change.
  const setLayoutGroupings = useCallback(value => setLayoutField('groupings', value), [setLayoutField]);
  // One call is one Undo step; `history: false` is for adopting an old value.
  const updateLayoutGroupings = useCallback((value, { history = true } = {}) => (
    dispatchLayout({ type: 'layout/updateGroupings', value, history })
  ), []);
  // Symmetry: pass the whole value, null (None), or an updater. Normalized
  // here. Like the other compat setters this does NOT record history; call
  // pushLayoutHistory() first when the edit should be undoable.
  const setLayoutSymmetry     = useCallback(value => setLayoutField(
    'symmetry',
    typeof value === 'function'
      ? current => normalizeSymmetry(value(current))
      : normalizeSymmetry(value),
  ), [setLayoutField]);
  const setLayoutSymmetryOfferDismissed = useCallback(value => setLayoutField('symmetryOfferDismissed', value === true), [setLayoutField]);
  const setSectionFamilies    = useCallback(value => setLayoutField('sectionFamilies', value), [setLayoutField]);
  const setLayoutLayerOrder  = useCallback(value => setLayoutField('layerOrder', value), [setLayoutField]);
  const setPatchBoard        = useCallback(value => setLayoutField('patchBoard', value), [setLayoutField]);

  // Undo history controls (single stack, shared by strip + patch-board edits).
  const pushLayoutHistory = useCallback(() => dispatchLayout({ type: 'layout/pushHistory' }), []);
  const [layoutHistoryError, setLayoutHistoryError] = useState('');
  const layoutHistLen     = layout._history.past.length;
  const layoutFutLen      = layout._history.future.length;

  // Patch-board mutation that joins the undo stack (patch edits are undoable).
  const updatePatchBoard = useCallback((mutate) => {
    dispatchLayout({ type: 'layout/pushHistory' });
    dispatchLayout({ type: 'layout/updatePatchBoard', mutate });
  }, []);
  const updateWiring = useCallback((mutate, options = {}) => {
    const { recordHistory = true, ...mutationOptions } = options;
    const result = mutateWiring(wiring, mutate, { strips, ...mutationOptions });
    if (!result.ok) return result;
    if (recordHistory) dispatchLayout({ type: 'layout/pushHistory' });
    dispatchLayout({ type: 'layout/setWiring', wiring: result.wiring });
    return result;
  }, [wiring, strips]);
  const updateStripKaleidoscope = useCallback((id, kaleidoscope, { recordHistory = true, reflectionPointDraft = null } = {}) => {
    if (recordHistory) dispatchLayout({ type: 'layout/pushHistory' });
    dispatchLayout(layoutActions.updateKaleidoscope(id, kaleidoscope, reflectionPointDraft));
  }, []);
  const replaceLayoutGeometry = useCallback((nextStrips, options = {}) => {
    const normalized = Array.isArray(nextStrips) ? nextStrips : [];
    dispatchLayout({
      type: 'layout/replaceGeometry',
      strips: normalized,
      patchBoard: options.patchBoard || createDefaultPatchBoard(normalized),
      wiring: options.wiring || makeDefaultWiring(normalized),
      nextStripSeq: normalized.reduce((max, strip) => {
        const match = /^strip-(\d+)$/.exec(strip?.id || '');
        return match ? Math.max(max, Number(match[1]) + 1) : max;
      }, 1),
    });
  }, []);
  const mapArtworkStrips = useCallback((strips, wiring, { replace = false, history = true } = {}) => {
    dispatchLayout({ type: 'layout/mapArtworkStrips', strips, wiring, replace, history });
  }, []);
  // Layout's arrangements ride on the compiled wiring so every save-to-card
  // path plays the active one (lib/cardArrangement.js).
  const compiledWiring = useMemo(() => compileWiring({ wiring, strips, groups: layoutLayerGroups, symmetry: layoutSymmetry, groupings: layoutGroupings || null }), [wiring, strips, layoutLayerGroups, layoutSymmetry, layoutGroupings]);

  // Selection dispatchers (LayoutScreen's single selection model rides on these).
  const selectStrip       = useCallback(id => dispatchLayout(layoutActions.selectStrip(id)), []);
  const selectStrips      = useCallback(ids => dispatchLayout(layoutActions.selectStrips(ids)), []);
  const toggleStripSel    = useCallback(id => dispatchLayout(layoutActions.toggleStrip(id)), []);
  const selectLayer       = useCallback(layerId => dispatchLayout(layoutActions.selectLayer(layerId)), []);
  const selectPaths       = useCallback(entries => dispatchLayout(layoutActions.selectPaths(entries)), []);
  const togglePathSel     = useCallback(entry => dispatchLayout(layoutActions.togglePath(entry)), []);
  const clearLayoutSelection = useCallback(() => dispatchLayout(layoutActions.clearSelection()), []);
  const renameLayoutSelection = useCallback(name => dispatchLayout(layoutActions.renameSelection(name)), []);

  // ── Pattern ──────────────────────────────────────────────────────────────
  const [activePatternId,  setActivePatternId]  = useState('aurora');
  const [palette,          setPalette]          = useState(defaults.pattern.palette);
  const [masterSpeed,      setMasterSpeed]      = useState(1.0);
  const [masterBrightness, setMasterBrightness] = useState(1.0);
  const [masterSaturation, setMasterSaturation] = useState(1.0);
  const [gammaEnabled,     setGammaEnabled]     = useState(false);
  const [gammaValue,       setGammaValue]       = useState(2.2);
  const [masterHueShift,   setMasterHueShift]   = useState(0); // -0.5 to 0.5, added to all hues
  const [patternParams,    setPatternParams]     = useState({});
  const [bpm,              setBpm]              = useState(120);
  const [projectId,        setProjectId]        = useState(defaults.id);
  const [projectName,      setProjectName]      = useState('Untitled Project');
  // Defect C1c: `origin` marks a project reconstructed from a card's own
  // readback (Setup's "Use this card's project") as not-a-complete-copy — see
  // projectCopyLabel.js's `projectCopyKind`, the one place this is read back
  // into a display label. Tracked here (not derived) so it survives exactly
  // like every other project field: set from the loaded project in
  // `applyProject`, emitted by `serializeProject`, and cleared to `null` the
  // moment `projectCopyKind`'s own artwork check stops treating it as partial
  // (no separate clearing action needed — see projectCopyLabel.js).
  const [origin,           setOrigin]           = useState(null);
  // The card this project was last saved to (see normalizeCardBinding).
  const [cardBinding,      setCardBinding]      = useState(null);
  const [expressionScenes, setExpressionScenesRaw] = useState(defaults.expressionScenes);
  // Looks the owner kept from the look designer: Studio only, stored beside the
  // project and never read by anything that builds the card's files. The ref
  // always holds the latest list, so each action can report its own result.
  const [designedLooks, setDesignedLooksRaw] = useState([]);
  const designedLooksRef = useRef([]);
  const commitDesignedLooks = useCallback(next => { designedLooksRef.current = next; setDesignedLooksRaw(next); }, []);
  const keepDesignedLook = useCallback(input => {
    const result = addDesignedLook(designedLooksRef.current, input);
    if (result.ok) commitDesignedLooks(result.looks);
    return result;
  }, [commitDesignedLooks]);
  const replaceKeptLook = useCallback((id, input) => {
    const result = replaceDesignedLook(designedLooksRef.current, id, input);
    if (result.ok) commitDesignedLooks(result.looks);
    return result;
  }, [commitDesignedLooks]);
  const renameKeptLook = useCallback((id, name) => commitDesignedLooks(renameDesignedLook(designedLooksRef.current, id, name)), [commitDesignedLooks]);
  const removeKeptLook = useCallback(id => commitDesignedLooks(removeDesignedLook(designedLooksRef.current, id)), [commitDesignedLooks]);
  const setExpressionScenes = useCallback(update => {
    setExpressionScenesRaw(current => applyExpressionScenesUpdate(current, update));
  }, []);
  const [motionSmoothing,  setMotionSmoothing]  = useState(defaults.pattern.motionSmoothing);
  // Live choice for the look being edited: do the sides mirror each other, or
  // play their own patterns. Saved with each look; only meaningful when the
  // piece has symmetry.
  const [sidesMirrored,    setSidesMirroredRaw] = useState(defaults.pattern.sidesMirrored !== false);
  const setSidesMirrored = useCallback(value => setSidesMirroredRaw(current => (
    (typeof value === 'function' ? value(current) : value) !== false
  )), []);

  // ── Timeline / show ──────────────────────────────────────────────────────
  const [showDuration,     setShowDuration]     = useState(600);
  const [timelinePlaying,  setTimelinePlaying]  = useState(false);
  const [timelinePlayhead, setTimelinePlayhead] = useState(52);

  // ── Live recording ────────────────────────────────────────────────────────
  const [liveRecording, setLiveRecording] = useState(false);
  const [liveQuantize,  setLiveQuantize]  = useState('free'); // 'free' | 'beat' | 'bar'

  // ── Symmetry settings ────────────────────────────────────────────────────
  const [symSettings, setSymSettings] = useState({
    ...DEFAULT_SYM_SETTINGS,
  });

  // ── Device/project hardware config ───────────────────────────────────────
  const [wledSegmentMap, setWledSegmentMap] = useState(defaults.devices.segmentMap || {});
  const [physicalControls, setPhysicalControls] = useState(defaults.devices.physicalControls);
  const [controllerProfiles, setControllerProfiles] = useState(defaults.devices.controllerProfiles || []);
  const [activeControllerId, setActiveControllerId] = useState(defaults.devices.activeControllerId || '');
  const [standaloneController, setStandaloneControllerRaw] = useState(defaults.devices.standaloneController || defaultStandaloneController());
  const applyRunSectionConversion = useCallback(result => {
    if (!result?.ok) return { ok: false, error: result?.error || 'The sections could not be separated.' };
    setLayoutHistoryError('');
    const migrated = migrateRunSectionReferences({
      controller: standaloneController, expressionScenes,
      patchIdentityMap: result.patchIdentityMap, identityMap: result.identityMap,
    });
    const sourceId = Object.keys(result.identityMap)[0];
    const newIds = result.identityMap[sourceId];
    const sourceDensity = layout.stripDensities?.[sourceId];
    const nextDensities = { ...layout.stripDensities };
    if (sourceDensity != null) newIds.forEach(id => { nextDensities[id] = sourceDensity; });
    const nextOverrides = { ...layout.stripCountOverrides };
    if (nextOverrides[sourceId]) newIds.forEach(id => { nextOverrides[id] = true; });
    const nextHidden = { ...layout.hidden };
    if (nextHidden[sourceId]) newIds.forEach(id => { nextHidden[id] = true; });
    const nextOrder = layout.layerOrder.flatMap(item => item.type === 'strip' && item.id === sourceId
      ? newIds.map(id => ({ ...item, id })) : [item]);
    dispatchLayout({ type: 'layout/convertRunSections', result: {
      ...result, stripDensities: nextDensities, stripCountOverrides: nextOverrides,
      hidden: nextHidden, layerOrder: nextOrder,
    } });
    setStandaloneControllerRaw(migrated.controller);
    setExpressionScenesRaw(migrated.expressionScenes);
    return { ok: true, identityMap: result.identityMap, patchIdentityMap: result.patchIdentityMap };
  }, [layout, standaloneController, expressionScenes]);
  const undoLayout = useCallback(() => {
    const migration = layout._history.past.at(-1)?.runConversion;
    if (migration) {
      try {
        const refs = migrateRunSectionReferences({
          controller: standaloneController, expressionScenes,
          ...migration, reverse: true,
        });
        setStandaloneControllerRaw(refs.controller);
        setExpressionScenesRaw(refs.expressionScenes);
      } catch (error) {
        setLayoutHistoryError(error.message);
        return { ok: false, error: error.message };
      }
    }
    setLayoutHistoryError('');
    dispatchLayout({ type: 'layout/undo' });
    return { ok: true };
  }, [layout, standaloneController, expressionScenes]);
  const redoLayout = useCallback(() => {
    const migration = layout._history.future.at(-1)?.runConversion;
    if (migration) {
      const refs = migrateRunSectionReferences({ controller: standaloneController, expressionScenes, ...migration });
      setStandaloneControllerRaw(refs.controller);
      setExpressionScenesRaw(refs.expressionScenes);
    }
    setLayoutHistoryError('');
    dispatchLayout({ type: 'layout/redo' });
    return { ok: true };
  }, [layout, standaloneController, expressionScenes]);
  const setStandaloneController = useCallback((value, { physicalColorConfirmed = false } = {}) => {
    const next = typeof value === 'function' ? value(standaloneController) : value;
    const kind = standaloneControllerPhysicalChangeKind(standaloneController, next);
    const boundary = invalidateWiringVerification(wiring, { kind });
    if (!boundary.ok) return boundary;
    const retained = retainCardPhysicalVerification({ wiring, nextWiring: boundary.wiring, standaloneController, nextStandaloneController: next, physicalColorConfirmed });
    if (retained.wiring !== wiring) dispatchLayout({ type: 'layout/setWiring', wiring: retained.wiring });
    setStandaloneControllerRaw(retained.standaloneController);
    return { ok: true, wiring: retained.wiring, errors: [] };
  }, [standaloneController, wiring]);
  // The section list is derived ONCE here, from the project's own strips,
  // patch board and compiled wiring, so every screen shows the same sections
  // in the same order under the same names. Screens that need a different
  // fallback look (Patterns warms an unknown default pattern) call
  // deriveProjectSectionTargets with their look; the structural inputs are
  // still this one set, which is what keeps the lists identical.
  const deriveProjectSectionTargets = useCallback(
    (defaultLook) => deriveSectionTargets({ strips, patchBoard, wiring, compiledWiring, symmetry: layoutSymmetry, sidesMirrored, defaultLook }),
    [strips, patchBoard, wiring, compiledWiring, layoutSymmetry, sidesMirrored],
  );
  const projectDefaultLookKey = JSON.stringify(normalizeSectionVisualLook(standaloneController?.defaultLook));
  const sectionTargets = useMemo(
    () => deriveProjectSectionTargets(normalizeSectionVisualLook(standaloneController?.defaultLook)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deriveProjectSectionTargets, projectDefaultLookKey],
  );
  const [portRoles, setPortRolesRaw] = useState(defaults.portRoles || defaultPortRoles());
  const setPortRoles = useCallback(value => {
    const next = typeof value === 'function' ? value(portRoles) : value;
    setPortRolesRaw(normalizePortRoles(next));
  }, [portRoles]);

  // ── Audio bands (0–1, updated by useAudio hook) ──────────────────────────
  const [audioBands, setAudioBands] = useState({ bass: 0, mid: 0, hi: 0, energy: 0 });

  // ── WLED ──────────────────────────────────────────────────────────────────
  const {
    ip: wledIp,
    setIp: setWledIp,
    connected: wledConnected,
    transport: wledTransport,
    error: wledError,
    connect: wledConnect,
    disconnect: wledDisconnect,
    push: wledPush,
    getInfo: wledGetInfo,
    getState: wledGetState,
  } = useWled();

  // ── Direct USB LED controller ────────────────────────────────────────────
  const {
    connected: usbLedConnected,
    connecting: usbLedConnecting,
    status: usbLedStatus,
    lastError: usbLedLastError,
    colorOrder: usbLedColorOrder,
    connect: usbLedConnect,
    disconnect: usbLedDisconnect,
    command: usbLedCommand,
    applyColorOrder: usbLedApplyColorOrder,
    calibrateColorOrder: usbLedCalibrateColorOrder,
    cycleColorOrder: usbLedCycleColorOrder,
    applyPixelCount: usbLedApplyPixelCount,
    push: usbLedPush,
    refreshStatus: usbLedRefreshStatus,
  } = useUsbLed();

  const pushOutputFrame = useCallback((pixels) => {
    wledPush(pixels);
    usbLedPush(pixels);
  }, [usbLedPush, wledPush]);

  const knownPatternIds = useMemo(() => new Set(PATTERNS.map(pattern => pattern.id)), []);
  const usbRotaryLastEventIdRef = useRef(0);
  const usbRotaryStartedAtRef = useRef(Date.now());

  useEffect(() => {
    const events = Array.isArray(usbLedStatus?.inputEvents) ? usbLedStatus.inputEvents : [];
    if (!events.length) return;
    const fresh = selectFreshUsbRotaryEvents(events, {
      lastEventId: usbRotaryLastEventIdRef.current,
      startedAt: usbRotaryStartedAtRef.current,
    });
    usbRotaryLastEventIdRef.current = fresh.lastEventId;
    if (!fresh.events.length) return;

    let brightnessCursor = masterBrightness;
    let patternCursor = activePatternId;
    for (const event of fresh.events) {
      const action = resolveRotaryInputAction({
        event,
        currentBrightness: brightnessCursor,
        currentPatternId: patternCursor,
        playlist: standaloneController.playlist,
        physicalControls,
        knownPatternIds,
        requireEnabled: false,
      });
      if (action?.type === 'brightness') {
        brightnessCursor = action.brightness;
        setMasterBrightness(action.brightness);
      } else if (action?.type === 'pattern') {
        patternCursor = action.patternId;
        setActivePatternId(action.patternId);
      }
    }
  }, [
    activePatternId,
    knownPatternIds,
    masterBrightness,
    physicalControls,
    setActivePatternId,
    setMasterBrightness,
    standaloneController.playlist,
    usbLedStatus?.inputEvents,
  ]);

  const lastUsbLedPixelCountRef = useRef(0);
  useEffect(() => {
    if (!usbLedConnected) return undefined;
    const totalPixels = strips.reduce((sum, strip) => (
      sum + (strip.pixels?.length || strip.pixelCount || 0)
    ), 0);
    if (totalPixels < 1) return undefined;
    const maxPixels = usbLedStatus?.maxPixels || 300;
    const controllerPixels = Math.max(1, Math.min(maxPixels, totalPixels));
    if (lastUsbLedPixelCountRef.current === controllerPixels) return undefined;

    const timer = setTimeout(() => {
      usbLedApplyPixelCount(controllerPixels)
        .then(() => { lastUsbLedPixelCountRef.current = controllerPixels; })
        .catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [strips, usbLedApplyPixelCount, usbLedConnected, usbLedStatus?.maxPixels]);

  // ── Auto-save state ───────────────────────────────────────────────────────
  const [lastSaved, setLastSaved] = useState(null);
  const [autosaveRestoredFrom, setAutosaveRestoredFrom] = useState(null);
  const [autosaveQuarantine, setAutosaveQuarantine] = useState(null);
  const registerProjectSnapshotContributor = useCallback((contributor) => {
    if (typeof contributor !== 'function') return () => {};
    projectSnapshotContributorsRef.current.add(contributor);
    return () => {
      projectSnapshotContributorsRef.current.delete(contributor);
    };
  }, []);

  const applyProject = useCallback((rawProject) => {
    const data = migrateProject(rawProject);
    if (!data) return false;
    // Bring back custom patterns this browser lacks; existing ones are never replaced.
    restoreEmbeddedCustomPatterns(data.embeddedCustomPatterns);
    const { layout, pattern, show, live, devices } = data;
    const shouldSeedDefaultLayout = !layout.svgText && !(layout.layers || []).length && !(layout.strips || []).length;
    const sourceStrips = shouldSeedDefaultLayout ? defaults.layout.strips : (layout.strips || []);
    const restoredStrips = restoreStripPixels(sourceStrips);
    setProjectId(data.id || defaults.id);
    setProjectName(data.name || defaults.name);
    setOrigin(data.origin ?? null);
    setCardBinding(data.cardBinding ?? null);
    setExpressionScenesRaw(data.expressionScenes);
    commitDesignedLooks(normalizeDesignedLooks(data.designedLooks).looks);
    // Reset the whole layout slice AND clear undo history — loading a project is
    // not undoable back into the previous project.
    dispatchLayout({
      type: 'layout/reset',
      init: {
        strips: restoredStrips,
        starterPending: layout.starterPending === true,
        viewBox: layout.viewBox || defaults.layout.viewBox,
        svgText: layout.svgText ?? null,
        hidden: layout.hidden || {},
        projectWarnings: layout.projectWarnings || [],
        layers: layout.layers || [],
        density: layout.density || defaults.layout.density,
        pxPerMm: layout.pxPerMm || defaults.layout.pxPerMm,
        editCounts: layout.editCounts || {},
        stripCountOverrides: layout.stripCountOverrides || {},
        stripDensities: layout.stripDensities || {},
        layerGroups: layout.layerGroups || [],
        groupings: layout.groupings || null,
        symmetry: layout.symmetry || null,
        symmetryOfferDismissed: layout.symmetryOfferDismissed === true,
        sectionFamilies: layout.sectionFamilies || [],
        layerOrder: layout.layerOrder || [],
        patchBoard: normalizePatchBoard(shouldSeedDefaultLayout ? defaults.layout.patchBoard : layout.patchBoard, restoredStrips),
        wiring: migrateWiring(layout.wiring, restoredStrips, layout.patchBoard),
      },
    });
    setActivePatternId(pattern.activePatternId || defaults.pattern.activePatternId);
    setPalette(pattern.palette?.length ? pattern.palette : defaults.pattern.palette);
    setMasterSpeed(pattern.masterSpeed ?? defaults.pattern.masterSpeed);
    setMasterBrightness(pattern.masterBrightness ?? defaults.pattern.masterBrightness);
    setMasterSaturation(pattern.masterSaturation ?? defaults.pattern.masterSaturation);
    setMasterHueShift(pattern.masterHueShift ?? defaults.pattern.masterHueShift);
    setGammaEnabled(pattern.gammaEnabled ?? defaults.pattern.gammaEnabled);
    setGammaValue(pattern.gammaValue ?? defaults.pattern.gammaValue);
    setPatternParams(pattern.patternParams || {});
    setBpm(pattern.bpm || defaults.pattern.bpm);
    setMotionSmoothing(pattern.motionSmoothing || defaults.pattern.motionSmoothing);
    setSidesMirroredRaw(pattern.sidesMirrored !== false);
    setShowDuration(show.duration || defaults.show.duration);
    setLiveRecording(!!live.recording);
    setLiveQuantize(live.quantize || defaults.live.quantize);
    setSymSettings({ ...DEFAULT_SYM_SETTINGS, ...(pattern.symSettings || {}) });
    setWledSegmentMap(devices.segmentMap || {});
    setPhysicalControls(devices.physicalControls || defaults.devices.physicalControls);
    setControllerProfiles(devices.controllerProfiles || []);
    setActiveControllerId(devices.activeControllerId || '');
    setStandaloneControllerRaw(defaultStandaloneController(devices.standaloneController));
    setPortRolesRaw(normalizePortRoles(data.portRoles));
    setWledIp(devices.wledIp || '');
    setProjectRevision(v => v + 1);
    return true;
  }, [setWledIp]);

  useEffect(() => {
    setPatchBoard(prev => normalizePatchBoard(prev, strips));
  }, [strips]);

  // ── Auto-load from localStorage on mount ─────────────────────────────────
  const didLoadRef = useRef(false);
  const restoredFromLibraryRef = useRef(false);
  const recoveryBaselineRef = useRef(null);
  useEffect(() => {
    if (didLoadRef.current) return;
    didLoadRef.current = true;
    try {
      recoveryBaselineRef.current = {
        primary: localStorage.getItem(LS_AUTOSAVE_KEY),
        backup: localStorage.getItem(LS_AUTOSAVE_BACKUP_KEY),
      };
    } catch { /* no reliable baseline for an unload write */ }
    try {
      if (initialProjectEnvelope?.project && initialProjectEnvelope?.contentHash) {
        repositoryHeadRef.current = {
          projectId: initialProjectEnvelope.projectId,
          contentHash: initialProjectEnvelope.contentHash,
        };
        suppressNextLifecycleEditRef.current = true;
        applyProject(initialProjectEnvelope.project);
        setAutosaveRestoredFrom('card');
        dispatchProjectLifecycle({
          type: 'boot',
          lifecycle: markPersisted(createProjectLifecycle(), 'card'),
        });
        return;
      }
      // Try each stored copy and keep the raw payload + reason when nothing
      // restores (parse failure, forward/unknown version, invalid shape).
      const { payload: savedProject, restoredFrom: savedCopy, failure, primaryFailure } =
        readPreferredStartupProject(LS_AUTOSAVE_KEY, LS_AUTOSAVE_BACKUP_KEY);

      // B-2: quarantine an unrestorable autosave payload NOW — synchronously,
      // before the first debounced flush can overwrite both live copies with
      // the default project. Never runs when a copy restored (failure is null),
      // including the corrupt-primary / healthy-backup case.
      const unrestorable = primaryFailure || failure;
      const quarantineRecord = unrestorable
        ? quarantineAutosavePayload(unrestorable.raw, { reason: unrestorable.reason })
        : readAutosaveQuarantine();
      if (quarantineRecord) {
        setAutosaveQuarantine({ at: quarantineRecord.at, reason: quarantineRecord.reason });
      }

      const legacyProject = savedProject ? null : readRestorableProjectJson(LS_AUTOSAVE_LEGACY_KEY).payload;
      const legacyLayoutProject = readRestorableProjectJson(LS_LAYOUT_LEGACY_KEY).payload;
      const project = resolveStartupProject({
        savedProject,
        legacyProject,
        legacyLayoutProject,
      });

      const restoredFrom = savedCopy === 'primary' ? 'autosave'
        : savedCopy === 'backup' ? 'backup'
          : savedCopy === 'library' ? 'library'
          : (migrateProject(legacyProject) || migrateProject(legacyLayoutProject)) ? 'legacy'
            : null;
      restoredFromLibraryRef.current = restoredFrom === 'library';

      // B-1: a startup restore is not an edit — suppress the fingerprint
      // change applyProject is about to cause, then set the truthful boot
      // lifecycle explicitly instead of letting it fall out as false-dirty.
      suppressNextLifecycleEditRef.current = true;
      applyProject(project);
      setAutosaveRestoredFrom(restoredFrom === 'library' ? null : restoredFrom);

      // The persisted lifecycle record only describes the v3 autosave payload;
      // legacy restores (and quarantined boots) never trust it.
      const lifecycleRecord = restoredFrom === 'autosave' || restoredFrom === 'backup'
        ? readProjectLifecycleRecord()
        : null;
      dispatchProjectLifecycle({
        type: 'boot',
        lifecycle: restoredFrom === 'library'
          ? markPersisted(createProjectLifecycle(), 'browser')
          : restoredFrom
            ? lifecycleForRestoredProject(lifecycleRecord)
            : createProjectLifecycle(),
      });
    } catch {}
  }, [applyProject, initialProjectEnvelope]);

  // ── Debounced auto-save ───────────────────────────────────────────────────
  const saveTimerRef = useRef(null);
  const serializeProject = useCallback(() => {
    const savedPatchBoard = normalizePatchBoard(patchBoard, strips);
    // The wiring owns the output count. Save matching metadata for older readers.
    savedPatchBoard.dataWireCount = wiring.outputs.length || savedPatchBoard.dataWireCount;
    let project = {
      version: PROJECT_VERSION,
      id: projectId,
      name: projectName,
      origin,
      ...(cardBinding ? { cardBinding } : {}),
      expressionScenes,
      portRoles,
      // Only written when the owner has kept a look, so a project without one saves exactly as before.
      ...designedLooksProjectFields(designedLooks),
      layout: {
        strips, starterPending, viewBox, svgText, hidden, projectWarnings,
        layers: layoutLayers,
        density: layoutDensity,
        pxPerMm: layoutPxPerMm,
        editCounts: layoutEditCounts,
        stripCountOverrides: layoutStripCountOverrides,
        stripDensities: layoutStripDensities,
        layerGroups: layoutLayerGroups,
        // Only written when set, so a project without symmetry saves (and
        // hashes) exactly as it did before symmetry existed.
        ...symmetryLayoutFields(layoutSymmetry, layoutSymmetryOfferDismissed),
        sectionFamilies,
        layerOrder: layoutLayerOrder,
        patchBoard: savedPatchBoard,
        wiring,
        // Layers: only written when they carry a choice (groupingsLayoutFields),
        // so a project without layers saves exactly as it did before.
        ...groupingsLayoutFields(groupingsForProject(layoutGroupings, strips) || null),
      },
      pattern: {
        activePatternId, palette, masterSpeed, masterBrightness, masterSaturation,
        masterHueShift, gammaEnabled, gammaValue, patternParams, bpm, symSettings,
        motionSmoothing, ...sidesMirroredPatternFields(sidesMirrored),
      },
      show: {
        duration: showDuration,
      },
      live: {
        recording: liveRecording,
        quantize: liveQuantize,
      },
      devices: {
        wledIp,
        segmentMap: wledSegmentMap,
        physicalControls,
        controllerProfiles,
        activeControllerId,
        standaloneController,
      },
    };

    for (const contributor of projectSnapshotContributorsRef.current) {
      try {
        const nextProject = contributor(project);
        if (nextProject && typeof nextProject === 'object') project = nextProject;
      } catch (error) {
        console.warn('Lightweaver project snapshot contributor failed', error);
      }
    }

    // Carry a copy of each custom pattern this project uses, so it opens
    // elsewhere with its looks intact. Absent when it uses none.
    return embedCustomPatterns(project);
  }, [
    projectId, projectName, origin, cardBinding, expressionScenes, designedLooks, strips, starterPending, viewBox, svgText, hidden, projectWarnings, patchBoard, wiring,
    layoutLayers, layoutDensity, layoutPxPerMm, layoutEditCounts, layoutStripCountOverrides, layoutStripDensities, layoutLayerGroups, layoutGroupings, layoutSymmetry, layoutSymmetryOfferDismissed, sectionFamilies, layoutLayerOrder,
    activePatternId, palette, masterSpeed, masterBrightness, masterSaturation,
    masterHueShift, gammaEnabled, gammaValue, patternParams, bpm, symSettings,
    motionSmoothing, sidesMirrored,
    showDuration,
    liveRecording, liveQuantize, wledIp, wledSegmentMap, physicalControls, controllerProfiles, activeControllerId, standaloneController,
    portRoles,
  ]);

  useEffect(() => {
    const fingerprint = JSON.stringify(serializeProject());
    // Very first run only records the baseline. It must NOT consume the
    // suppression flag: the boot effect (declared earlier, same commit) has
    // already armed it for the applyProject state that lands next commit.
    if (!projectFingerprintRef.current) {
      projectFingerprintRef.current = fingerprint;
      return;
    }
    if (projectFingerprintRef.current === fingerprint) return;
    projectFingerprintRef.current = fingerprint;
    if (suppressNextLifecycleEditRef.current) {
      // A suppressed replacement (boot restore / project replace) is not an
      // edit. The flag stays armed until the replacement actually changes the
      // fingerprint, then clears.
      suppressNextLifecycleEditRef.current = false;
      return;
    }
    dispatchProjectLifecycle({ type: 'edited' });
  }, [serializeProject]);

  // Keep the persisted lifecycle record in sync with the live lifecycle so a
  // reload can distinguish "Saved in browser" from restored-unsaved work. The
  // first run is skipped: it still sees the pre-boot placeholder state and
  // must not clobber the record the boot effect just read. (Declared after
  // `serializeProject` because its deps reference it.)
  const lifecycleRecordWriteReadyRef = useRef(false);
  useEffect(() => {
    if (!lifecycleRecordWriteReadyRef.current) {
      lifecycleRecordWriteReadyRef.current = true;
      return;
    }
    // The current structural fingerprint is supplied lazily: it is what lets a
    // verified installation record survive look edits into the persisted
    // record (structurallyInstalledRecord's condition), and it is only
    // computed when such a survived record actually needs proving.
    writeProjectLifecycleRecord(lifecycleRecordFromState(
      projectLifecycle,
      () => studioFingerprintsForCard(serializeProject()),
    ));
  }, [projectLifecycle, serializeProject]);

  const saveBrowserRecovery = useCallback((expectedCopies) => (
    writeRestorableProjectJsonWithBackup(LS_AUTOSAVE_KEY, LS_AUTOSAVE_BACKUP_KEY, serializeProject(), {
      expectedCopies,
      onMirrored: text => { recoveryBaselineRef.current = { primary: text, backup: text }; },
    })
  ), [serializeProject]);

  const flushProjectAutosave = useCallback(() => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    try {
      const saved = saveBrowserRecovery();
      if (saved) setLastSaved(Date.now());
      if (saved && repository?.save) {
        const project = serializeProject();
        const lifecycleSnapshot = projectLifecycleRef.current;
        const persistenceMarker = repositoryPersistenceMarker(repository, lifecycleSnapshot);
        repositoryQueueRef.current = repositoryQueueRef.current
          .then(async () => {
            repositoryHeadRef.current = await saveAutosaveProjectSnapshot({
              repository,
              project,
              head: repositoryHeadRef.current,
              localRevision: Math.max(1, lifecycleSnapshot.editedRevision + 1),
            });
            setLastSaved(Date.now());
            if (persistenceMarker) {
              dispatchProjectLifecycle({ type: 'persisted', ...persistenceMarker });
            }
          })
          .catch(error => console.warn('Lightweaver project repository save failed', error));
      }
      return saved;
    } catch {
      return false;
    }
  }, [repository, saveBrowserRecovery, serializeProject]);

  useEffect(() => {
    // A saved library copy recovered over an unreadable primary must not
    // immediately erase the old primary and backup merely by being opened.
    if (deferAutosaveForSavedLibraryRestore(restoredFromLibraryRef.current, projectLifecycle)) return undefined;
    restoredFromLibraryRef.current = false;
    saveTimerRef.current = setTimeout(flushProjectAutosave, 500);
    const savePendingRecovery = () => {
      const current = projectLifecycleRef.current;
      if (saveTimerRef.current === null || !hasUnsavedChanges(current)
        || current.generation !== projectLifecycle.generation
        || current.editedRevision !== projectLifecycle.editedRevision) return;
      // Only the current browser draft can be saved synchronously on exit.
      // Leave the repository queue and its conflict handling to the normal flush.
      try {
        if (saveBrowserRecovery(recoveryBaselineRef.current)) return;
        // A page held in the back/forward cache must not later run the same
        // stale timer against a newer draft it already declined to overwrite.
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      } catch { /* previous recovery copies remain */ }
    };
    window.addEventListener('pagehide', savePendingRecovery);
    return () => {
      window.removeEventListener('pagehide', savePendingRecovery);
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    };
  }, [flushProjectAutosave, projectLifecycle, saveBrowserRecovery]);

  const loadProject = useCallback((data) => {
    return applyProject(data);
  }, [applyProject]);

  const newProject = useCallback(() => {
    applyProject(createDefaultProject());
  }, [applyProject]);

  const replaceProject = useCallback(async (candidate, options = {}) => {
    let replacementMarker = null;
    const result = await replaceProjectSafely({
      candidate,
      validate: value => migrateProject(value),
      dirty: hasUnsavedChanges(projectLifecycleRef.current),
      canApply: options.canApply,
      confirmDiscard: options.confirmDiscard || (validated => requestReplacementConfirmation({
        currentName: projectName,
        incomingName: validated?.name,
      })),
      apply: validated => {
        suppressNextLifecycleEditRef.current = true;
        applyProject(validated);
        const nextLifecycle = dispatchProjectLifecycle({ type: 'replaced' });
        replacementMarker = {
          generation: nextLifecycle.generation,
          revision: nextLifecycle.editedRevision,
        };
      },
    });
    return result.ok ? { ...result, marker: replacementMarker } : result;
  }, [applyProject, dispatchProjectLifecycle, projectName, requestReplacementConfirmation]);

  const replaceWithNewProject = useCallback(options => replaceProject(createDefaultProject(), options), [replaceProject]);
  const dismissQuarantine = useCallback(() => {
    clearAutosaveQuarantine();
    setAutosaveQuarantine(null);
  }, []);
  // Shell-facing autosave status: when the project last flushed, where the
  // boot restore came from, and whether an unrestorable payload was
  // quarantined (lw_autosave_v3_quarantine) instead of being overwritten.
  const autosaveStatus = useMemo(() => ({
    lastSavedAt: lastSaved,
    restoredFrom: autosaveRestoredFrom,
    quarantine: autosaveQuarantine,
    dismissQuarantine,
  }), [lastSaved, autosaveRestoredFrom, autosaveQuarantine, dismissQuarantine]);
  const markProjectPersisted = useCallback((destination, marker = {}) => dispatchProjectLifecycle({
    type: 'persisted',
    destination,
    generation: marker?.generation,
    revision: marker?.revision,
  }), []);
  const markProjectEdited = useCallback(() => dispatchProjectLifecycle({ type: 'edited' }), []);
  const isProjectLifecycleMarkerCurrent = useCallback(marker => (
    Number.isSafeInteger(marker?.generation)
      && marker.generation === projectLifecycleRef.current.generation
      && Number.isSafeInteger(marker?.revision)
      && marker.revision === projectLifecycleRef.current.editedRevision
  ), []);
  // Every install to a card also leaves two notes of which project the card
  // plays: a binding inside the project itself (so a signed-in library carries
  // it to any browser) and a local map entry (the fallback for a wiped card).
  // `options.project` is for a caller that has just replaced the open project
  // in the same tick, when serializeProject() still names the old one.
  const markProjectInstalled = useCallback((installation, options = {}) => {
    const result = dispatchProjectLifecycle({ type: 'installed', installation });
    try {
      if (installation?.cardId && installation.verified !== false) {
        const project = options.project || serializeProject();
        const binding = normalizeCardBinding({
          cardId: installation.cardId,
          projectRevision: installation.projectRevision,
          at: Date.now(),
        });
        // Not an edit: the binding rides along with the install it records.
        // Skipped when it already says the same, so it never churns autosave.
        if (binding && !options.project && (cardBinding?.cardId !== binding.cardId
          || cardBinding?.projectRevision !== binding.projectRevision)) {
          suppressNextLifecycleEditRef.current = true;
          setCardBinding(binding);
        }
        rememberCardProject(installation.cardId, {
          projectId: project.id,
          name: project.name,
          fingerprint: installation.studioFingerprint || studioFingerprintForCard(project),
          libraryRecordId: ensureLibraryRecordFor(project, {
            listRecords: listProjectLibraryRecords,
            createRecord: createProjectLibraryRecord,
            saveRecord: saveProjectLibraryRecord,
          }),
        });
      }
    } catch { /* the notes are a convenience; the install already succeeded */ }
    return result;
  }, [serializeProject, cardBinding]);
  // Reads the live lifecycle (not the render snapshot), so a caller that has
  // just replaced the project can record the installation against the
  // generation/revision that replacement actually produced.
  const readProjectLifecycle = useCallback(() => projectLifecycleRef.current, []);
  const reverifyProjectInstallation = useCallback(
    evidence => dispatchProjectLifecycle({ type: 'reverified', evidence }),
    [],
  );
  const commitProjectStateWithoutEdit = useCallback(commit => {
    suppressNextLifecycleEditRef.current = true;
    commit();
  }, []);
  const markCardLookConfirmed = useCallback(look => {
    setConfirmedCardLook(look ? JSON.parse(JSON.stringify(look)) : null);
  }, []);

  return (
    <ProjectContext.Provider value={{
      // Layout
      strips, setStrips,
      starterPending,
      viewBox, setViewBox,
      svgText, setSvgText,
      hidden,  setHidden,
      projectWarnings,
      layoutLayers,      setLayoutLayers,
      layoutDensity,     setLayoutDensity,
      layoutPxPerMm,     setLayoutPxPerMm,
      layoutEditCounts,  setLayoutEditCounts,
      layoutStripCountOverrides, setLayoutStripCountOverrides,
      layoutStripDensities, setLayoutStripDensities,
      layoutLayerGroups, setLayoutLayerGroups,
      layoutGroupings, setLayoutGroupings, updateLayoutGroupings,
      layoutSymmetry, setLayoutSymmetry, layoutSymmetryOfferDismissed, setLayoutSymmetryOfferDismissed,
      sidesMirrored, setSidesMirrored,
      sectionFamilies, setSectionFamilies,
      layoutLayerOrder,  setLayoutLayerOrder,
      patchBoard,        setPatchBoard,
      updatePatchBoard,
      wiring, updateWiring, compiledWiring, applyRunSectionConversion,
      sectionTargets, deriveProjectSectionTargets,
      updateStripKaleidoscope,
      replaceLayoutGeometry, mapArtworkStrips,
      // Layout undo/redo (single shared snapshot stack)
      pushLayoutHistory, undoLayout, redoLayout, layoutHistoryError,
      layoutHistLen,     layoutFutLen,
      // Layout selection (reducer-owned; consumed from step 9 on)
      selection,
      selectStrip,       selectStrips,
      toggleStripSel,
      selectLayer,       selectPaths,
      togglePathSel,     clearLayoutSelection,
      renameLayoutSelection,
      projectRevision,
      projectLifecycle,
      projectLifecycleLabel: lifecycleLabel(projectLifecycle),
      projectHasUnsavedChanges: hasUnsavedChanges(projectLifecycle),
      confirmedCardLook,
      // Pattern
      activePatternId, setActivePatternId,
      palette,         setPalette,
      masterSpeed,     setMasterSpeed,
      masterBrightness, setMasterBrightness,
      masterSaturation, setMasterSaturation,
      gammaEnabled,    setGammaEnabled,
      gammaValue,      setGammaValue,
      masterHueShift,  setMasterHueShift,
      patternParams,   setPatternParams,
      bpm,             setBpm,
      projectId, setProjectId,
      projectName,     setProjectName,
      origin,          setOrigin,
      expressionScenes, setExpressionScenes,
      designedLooks, keepDesignedLook, replaceKeptLook, renameKeptLook, removeKeptLook,
      motionSmoothing, setMotionSmoothing,
      // Timeline
      showDuration,    setShowDuration,
      timelinePlaying, setTimelinePlaying,
      timelinePlayhead, setTimelinePlayhead,
      // Live recording
      liveRecording,   setLiveRecording,
      liveQuantize,    setLiveQuantize,
      // Symmetry
      symSettings,     setSymSettings,
      // Audio
      audioBands,      setAudioBands,
      // WLED
      wledIp,          setWledIp,
      wledConnected,   wledTransport,
      wledError,
      wledConnect,     wledDisconnect,
      wledPush,        wledGetInfo,
      wledGetState,
      usbLedConnected, usbLedConnecting,
      usbLedStatus,    usbLedLastError,
      usbLedColorOrder,
      usbLedConnect,   usbLedDisconnect,
      usbLedCommand,   usbLedApplyColorOrder,
      usbLedCalibrateColorOrder,
      usbLedCycleColorOrder,
      usbLedApplyPixelCount,
      usbLedRefreshStatus,
      pushOutputFrame,
      wledSegmentMap,  setWledSegmentMap,
      physicalControls, setPhysicalControls,
      controllerProfiles, setControllerProfiles,
      activeControllerId, setActiveControllerId,
      standaloneController, setStandaloneController,
      portRoles, setPortRoles,
      // Project persistence
      serializeProject,
      flushProjectAutosave,
      loadProject: replaceProject,
      replaceProject,
      replaceWithNewProject,
      requestReplacementConfirmation,
      markProjectPersisted,
      markProjectEdited,
      isProjectLifecycleMarkerCurrent,
      markProjectInstalled,
      readProjectLifecycle,
      reverifyProjectInstallation,
      commitProjectStateWithoutEdit,
      markCardLookConfirmed,
      registerProjectSnapshotContributor,
      newProject,
      lastSaved,
      autosaveStatus,
      projectRepository: repository,
      projectRepositorySource: repository?.source || { kind: 'browser', label: 'This browser' },
    }}>
      {children}
      {pendingReplacement &&
        <div ref={replacementBackdropRef} className="project-replacement-backdrop">
          <section
            ref={replacementDialogRef}
            className="project-replacement-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="project-replacement-title"
          >
            <h2 id="project-replacement-title">Replace current project?</h2>
            <p><strong>{pendingReplacement.currentName}</strong> has changes that are not saved in the browser or a file.</p>
            <p>Replace it with <strong>{pendingReplacement.incomingName}</strong>?</p>
            <div className="project-replacement-actions">
              <button ref={keepEditingRef} type="button" className="btn" onClick={() => dismissReplacement(false)}>Keep editing</button>
              <button type="button" className="btn primary" onClick={() => dismissReplacement(true)}>Replace project</button>
            </div>
          </section>
        </div>
      }
    </ProjectContext.Provider>
  );
}

export function useProject() {
  return useContext(ProjectContext);
}
