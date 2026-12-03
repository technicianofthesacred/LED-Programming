import { useEffect, useMemo, useRef, useState } from 'react';
import { downloadJsonFile } from '../lib/downloadFile.js';
import { PATTERN_LAB_BLEND_MODES } from '../lib/patternLabCompositor.js';
import {
  classifyPatternLabCompatibility,
  createPatternLabDiagnosticsSnapshot,
  createPatternLabSimplificationVariant,
} from '../lib/patternLabCompatibility.js';
import { PATTERN_LAB_EVOLUTION_CHARACTERS } from '../lib/patternLabEvolution.js';
import { bakePatternLabRecipe } from '../lib/lwseqBake.js';
import { verifySceneExpressionFlowBake } from '../lib/sceneExpressionRecording.js';
import { resolveFlowRecordingScene } from '../lib/flowRecordingReopen.js';
import { createRecordedSequenceAsset, applyRecordedSequenceAsset } from '../lib/recordedSequenceAsset.js';
import { OFFLINE_AUDIO_CAPABILITY } from '../lib/offlineAudioLanes.js';
import { compileColorJourneyNativeRecipe } from '../lib/colorJourneyNative.js';
import { buildCardRuntimePackageFromProject } from '../lib/cardRuntimeProject.js';
import { prepareCardStoragePayload } from '../lib/cardStoragePayload.js';
import { applyPatternLabHandoff, createPatternLabHandoff, prospectivePatternLabLookIdentity } from '../lib/patternLabHandoff.js';
import {
  PATTERN_LAB_GENERATOR_IDS,
  estimatePatternLabGeneratorBudgets,
} from '../lib/patternLabGenerators.js';
import { resolvePatternLabControls } from '../lib/patternLabControls.js';
import {
  applyColorJourneyVariation,
  createColorJourneyVariations,
  createSlowColorDriftJourney,
} from '../lib/colorJourney.js';
import {
  clearPatternEditSession,
  consumePatternLabEditHandoff,
  readPatternEditSession,
  writePatternEditSession,
} from '../lib/patternEditSession.js';
import { recipeFromLook, recipeFromSequenceAsset } from '../lib/patternLabFromLook.js';
import { recipeFromPattern } from '../lib/patternLabPatternAdapter.js';
import {
  addPatternLabLayer, movePatternLabLayer, removePatternLabLayer,
  patternLabLayerBaseSupport, updatePatternLabLayer, validatePatternLabLayerTargets,
} from '../lib/patternLabLayers.js';
import { createPatternLabRecipe, normalizePatternLabRecipe, PATTERN_LAB_RECIPE_VERSION } from '../lib/patternLabRecipe.js';
import {
  deletePatternLabDraft,
  readPatternLabDraftState,
  readPatternLabDrafts,
  savePatternLabDraft,
  writePatternLabDrafts,
} from '../lib/patternLabStorage.js';
import {
  MAX_DRAFT_NAME_LENGTH,
  createSavedCopy,
  describeSaveOptions,
  restoreDraftAtIndex,
  sanitizeDraftName,
  uniqueDraftName,
} from '../lib/patternLabDraftActions.js';
import { PATTERN_LAB_WORKER_BUDGETS } from '../lib/patternLabWorkerProtocol.js';
import { isBuiltInPattern, listPatterns } from '../lib/patternRegistry.js';
import { applySavedLookToPatchBoard } from '../lib/sectionLookModel.js';
import { flattenToStripView } from '../lib/patternLabStripView.js';
import {
  PATTERN_LAB_WHOLE_PIECE_ID,
  replacePatternLabSectionBase,
  resolvePatternLabEditAreas,
  resolvePatternLabSectionState,
  retargetPatternLabRecipe,
} from '../lib/patternLabSectionEditing.js';
import { useCloudLibrary } from '../state/CloudLibraryContext.jsx';
import { useProject } from '../state/ProjectContext.jsx';
import useLiveAudioBands from '../hooks/useLiveAudioBands.js';
import PatternLabControls from './PatternLabControls.jsx';
import PatternLabLayers from './PatternLabLayers.jsx';
import PatternLabDiagnostics from './PatternLabDiagnostics.jsx';
import PatternLabEvolution from './PatternLabEvolution.jsx';
import PatternLabExport from './PatternLabExport.jsx';
import PatternLabJourney from './PatternLabJourney.jsx';
import PatternLabPreview from './PatternLabPreview.jsx';
import ColorJourneyComposer from './ColorJourneyComposer.jsx';
import SceneExpressionEditor from '../scene-expression/SceneExpressionEditor.jsx';
import './pattern-lab.css';

const WORKFLOW = [
  ['Choose', 'Pick the pattern you want to begin with.', 'Choose a starting pattern', <svg viewBox="0 0 24 24"><path d="M4 7h6l2 2h8v10H4z"/><path d="M12 12v4M10 14h4"/></svg>],
  ['Edit', 'Shape it with controls that apply to this pattern.', 'Edit color, movement, brightness, and speed', <svg viewBox="0 0 24 24"><path d="M4 7h7M15 7h5M4 12h3M11 12h9M4 17h10M18 17h2"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="16" cy="17" r="2"/></svg>],
  ['Evolve', 'Build a five-to-fifteen-minute journey.', 'Build a long-changing journey', <svg viewBox="0 0 24 24"><path d="M4 14c2-5 4-5 6 0s4 5 6 0 3-4 4-2"/><path d="M4 8h16"/></svg>],
  ['Add to Looks', 'Add or update this look in the project.', 'Finish in Patterns', <svg viewBox="0 0 24 24"><path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h7V3M8 15h8v6H8z"/></svg>],
];
const COMPATIBILITY_OUTCOMES = [
  ['live-on-card', 'Live on card'],
  ['bake-to-card', 'Bake to card'],
  ['simplify-for-card', 'Simplify for card'],
  ['studio-only', 'Studio only'],
];
// Plain-language badge shown next to the promoted project-handoff button.
// Every string here is checked against what createPatternLabHandoff
// (patternLabHandoff.js) actually does for that classification — it must
// never claim a route that createPatternLabHandoff cannot complete today.
//   - live-on-card: handoff succeeds immediately as a saved look.
//   - bake-to-card: handoff succeeds only after a completed bake; there is
//     no live streaming from Studio to fall back on, so the badge points at
//     the recording step instead of inventing one.
//   - simplify-for-card: the recipe itself is not eligible for anything;
//     only a simplified variant (created below) can become native or baked.
//   - studio-only: neither native nor bake-eligible even after
//     simplification. No route exists yet — say so, don't imply recording
//     or streaming will save it.
const COMPATIBILITY_BADGES = {
  'live-on-card': 'Plays on the piece as-is',
  'bake-to-card': 'Can be recorded to the piece',
  'simplify-for-card': 'Too complex for the piece as designed — simplify it to continue',
  'studio-only': "Can't reach the piece yet — plays only in Studio",
};
// What tapping the promoted button actually does per classification. Kept
// next to the badge copy so the two can never drift out of sync with each
// other or with createPatternLabHandoff's real behavior.
const PROMOTED_ACTION_HINTS = {
  'live-on-card': 'Adds a new saved look to your project right now.',
  'bake-to-card': 'Opens the recording step below — it renders a video of light the card can replay.',
  'simplify-for-card': 'Opens a simplified copy you can create below. Your current design stays unchanged.',
  'studio-only': 'This design can’t reach the piece yet. See Card compatibility & diagnostics below for why.',
};

function compatibilityBadge(compatibility, recipe = null) {
  if (!compatibility) return null;
  if (recipe?.base?.kind === 'color-journey' && compatibility.classification === 'live-on-card') return 'Standalone ready';
  return COMPATIBILITY_BADGES[compatibility.classification] || null;
}

function promotedActionLabel(compatibility, updating = false) {
  if (!compatibility) return 'Use in Project';
  return updating ? 'Update in Looks' : 'Add to Looks';
}

function promotedActionHint(compatibility, recipe = null) {
  if (!compatibility) return '';
  if (recipe?.base?.kind === 'color-journey' && compatibility.classification === 'live-on-card') {
    return 'Install on a card with Color Journey support; starts at the first color when selected or powered on.';
  }
  if (compatibility.classification !== 'live-on-card') {
    return `Keeps this editable design in Patterns. ${COMPATIBILITY_BADGES[compatibility.classification]} and it will stay out of card installs until it has a safe card route.`;
  }
  return PROMOTED_ACTION_HINTS[compatibility.classification] || '';
}

// -- Piece color -------------------------------------------------------
// The card derives its actual on-wall hue from the middle swatch of
// recipe.palette (lookFromRecipe in patternLabHandoff.js), unconditionally,
// for every pattern. That is the one honest color control: a single hue
// that is always what the piece plays, instead of a 6-swatch editor that
// only 2 of 130 library patterns ever read for their own preview pixels.
// Shifting every swatch by the same hue delta keeps a pattern's original
// relative palette shape (useful for gradient/blocks, which draw every
// swatch) while making the middle swatch land exactly on the picked hue.
function hexToHsl(hex) {
  const clean = String(hex || '').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
  const value = Number.parseInt(full, 16);
  if (full.length !== 6 || !Number.isFinite(value)) return [30, 0.6, 0.5];
  const r = ((value >> 16) & 255) / 255;
  const g = ((value >> 8) & 255) / 255;
  const b = (value & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return [0, 0, l];
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

function hslToHex(hue, saturation, lightness) {
  const h = ((hue % 360) + 360) % 360;
  const s = Math.min(1, Math.max(0, saturation));
  const l = Math.min(1, Math.max(0, lightness));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r0, g0, b0] = h < 60 ? [c, x, 0]
    : h < 120 ? [x, c, 0]
      : h < 180 ? [0, c, x]
        : h < 240 ? [0, x, c]
          : h < 300 ? [x, 0, c]
            : [c, 0, x];
  const toByte = channel => Math.round((channel + m) * 255).toString(16).padStart(2, '0');
  return `#${toByte(r0)}${toByte(g0)}${toByte(b0)}`;
}

function paletteBaseHue(palette) {
  const swatches = Array.isArray(palette) && palette.length ? palette : ['#f0a04a'];
  const [hue] = hexToHsl(swatches[Math.floor(swatches.length / 2)]);
  return hue;
}

function shiftPaletteHue(palette, targetHueDegrees) {
  const swatches = Array.isArray(palette) && palette.length ? palette : ['#f0a04a'];
  const delta = targetHueDegrees - paletteBaseHue(swatches);
  return swatches.map(hex => {
    const [h, s, l] = hexToHsl(hex);
    return hslToHex(h + delta, s, l);
  });
}
const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_IMPORT_NODES = 2000;
const MAX_IMPORT_DEPTH = 12;
const PATTERN_LAB_PREVIEW_FPS = PATTERN_LAB_WORKER_BUDGETS.previewFps;
const GENERATOR_NAMES = {
  particles: 'Particle Drift',
  ripple: 'Living Ripples',
  'random-walkers': 'Wandering Trails',
  'cellular-field': 'Cellular Field',
  'gray-scott-1d': 'Reaction Diffusion',
};

function cloneRecipe(recipe) {
  return JSON.parse(JSON.stringify(recipe));
}

function geometryPixelCount(geometry) {
  if (!Array.isArray(geometry?.strips) || geometry.strips.length === 0) return null;
  let count = 0;
  for (const strip of geometry.strips) {
    const value = Array.isArray(strip?.pixels) ? strip.pixels.length : Number(strip?.pixelCount);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    count += value;
    if (!Number.isSafeInteger(count)) return null;
  }
  return count > 0 ? count : null;
}

function visibleGeometryPixelCount(geometry) {
  const visible = (geometry?.strips || []).filter(strip => !geometry?.hidden?.[strip.id]);
  if (!visible.length) return null;
  return geometryPixelCount({ strips: visible });
}

function previewMasterBrightness(recipe, previewTime) {
  return resolvePatternLabControls(recipe, previewTime).effectiveBrightness;
}

function allVisibleStripBrightnessZero(geometry, masterBrightness) {
  const visible = (geometry?.strips || []).filter(strip => !geometry?.hidden?.[strip.id]);
  return visible.length > 0 && visible.every(strip => {
    const stripBrightness = Number(strip?.brightness);
    const normalized = Number.isFinite(stripBrightness) ? stripBrightness : 1;
    return normalized * masterBrightness <= 0.01;
  });
}

function hasKnownStatelessRuntime(recipe) {
  if (recipe?.base?.kind === 'color-journey') return (recipe.layers || []).length === 0;
  if (recipe?.base?.kind !== 'lightweaver-pattern' || !isBuiltInPattern(recipe.base.patternId)) return false;
  return (recipe.layers || []).every(layer => (
    layer?.generator?.kind === 'lightweaver-pattern'
      && isBuiltInPattern(layer.generator.patternId)
  ));
}

function runtimeMetricsFor(recipe, geometry) {
  const pixelCount = geometryPixelCount(geometry);
  // Empty strings are the classifier's explicit "unknown" input. Supplying
  // every runtime key prevents imported recipe estimates from being trusted.
  const metrics = {
    pixelCount: '',
    fps: PATTERN_LAB_PREVIEW_FPS,
    operationsPerFrame: '',
    stateBytes: '',
    framebufferBytes: '',
  };
  if (pixelCount === null) return metrics;
  metrics.pixelCount = pixelCount;
  metrics.framebufferBytes = pixelCount * 3;
  if (hasKnownStatelessRuntime(recipe)) {
    metrics.stateBytes = 0;
    // Match the native Color Journey renderer's per-pixel operation estimate.
    const operationsPerPixel = recipe.base.kind === 'color-journey' ? 32 : 64;
    metrics.operationsPerFrame = pixelCount * operationsPerPixel * (1 + (recipe.layers?.length || 0));
  } else if (PATTERN_LAB_GENERATOR_IDS.includes(recipe?.base?.kind)) {
    const generator = estimatePatternLabGeneratorBudgets(recipe.base.kind, {
      sampleCount: Math.min(pixelCount, PATTERN_LAB_WORKER_BUDGETS.finalSamples),
      seed: recipe.seed,
    });
    metrics.stateBytes = generator.stateBytes;
    metrics.operationsPerFrame = generator.operationsPerFrame;
  }
  return metrics;
}

function compatibilityFor(recipe, geometry, project = null, options = {}) {
  const metrics = runtimeMetricsFor(recipe, geometry);
  const initial = classifyPatternLabCompatibility(recipe, { metrics, ...options });
  if (recipe?.base?.kind === 'color-journey' && initial.classification === 'live-on-card' && project) {
    try {
      if (project.starterPending === true) {
        throw new RangeError('Finish the project layout before marking this Color Journey standalone ready.');
      }
      const existingLooks = project.standaloneController?.looks || [];
      const identity = prospectivePatternLabLookIdentity(recipe, project.standaloneController);
      if (existingLooks.length >= 12 && !identity.updating) {
        throw new RangeError('This project already has the maximum of 12 saved looks.');
      }
      compileColorJourneyNativeRecipe({
        recipe,
        strips: project.strips,
        groups: project.layoutLayerGroups,
        wiring: project.wiring,
        compiledWiring: project.compiledWiring,
        hidden: project.hidden,
        symSettings: project.symSettings,
      });
      const lookId = identity.id;
      const priorLook = identity.existingLook;
      const controller = structuredClone(project.standaloneController || {});
      controller.looks = [
        ...(controller.looks || []).filter(look => look?.id !== lookId),
        {
          id: lookId,
          label: identity.label,
          defaultLook: { patternId: 'aurora', brightness: recipe.playback?.brightness },
          patternLabRecipe: recipe,
          ...(priorLook?.nativeRecipe ? { nativeRecipe: priorLook.nativeRecipe } : {}),
          ...(priorLook?.nativeRecipeLayoutKey ? { nativeRecipeLayoutKey: priorLook.nativeRecipeLayoutKey } : {}),
        },
      ];
      const existingPlaylist = controller.playlist || [];
      controller.playlist = existingPlaylist.some(item => item?.lookId === lookId || item?.comboId === lookId)
        ? existingPlaylist
        : [...existingPlaylist, { id: lookId, type: 'combo', lookId, label: identity.label, enabled: true }];
      prepareCardStoragePayload(buildCardRuntimePackageFromProject({
        projectId: project.projectId,
        projectName: project.projectName,
        strips: project.strips,
        patchBoard: project.patchBoard,
        wiring: project.wiring,
        compiledWiring: project.compiledWiring,
        symSettings: project.symSettings,
        standaloneController: controller,
      }));
    } catch (error) {
      return {
        ...initial,
        classification: 'studio-only',
        reasons: [{ code: 'color-journey-project-invalid', message: error?.message || 'The current project layout cannot play this journey standalone.' }],
        actions: [],
      };
    }
  }
  if (!initial.simplification?.variant) return initial;
  return classifyPatternLabCompatibility(recipe, {
    metrics,
    simplificationMetrics: runtimeMetricsFor(initial.simplification.variant, geometry),
    ...options,
  });
}

function mappedCoordinate(geometry) {
  const points = (geometry?.strips || []).flatMap(strip => (
    Array.isArray(strip?.pixels) ? strip.pixels : []
  )).filter(point => Number.isFinite(Number(point?.x)) && Number.isFinite(Number(point?.y)));
  if (!points.length) return {};
  const xs = points.map(point => Number(point.x));
  const ys = points.map(point => Number(point.y));
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  const x = xMax === xMin ? 0.5 : (xs[0] - xMin) / (xMax - xMin);
  const y = yMax === yMin ? 0.5 : (ys[0] - yMin) / (yMax - yMin);
  const offsetX = x - 0.5;
  const offsetY = y - 0.5;
  return {
    x,
    y,
    stripProgress: Number.isFinite(Number(points[0].p)) ? Number(points[0].p) : 0,
    radius: Math.min(1, Math.hypot(offsetX, offsetY) / Math.SQRT1_2),
    angle: (Math.atan2(offsetY, offsetX) + Math.PI) / (Math.PI * 2),
  };
}

function withEvolutionDisabled(recipe) {
  return normalizePatternLabRecipe({
    ...cloneRecipe(recipe),
    evolution: { ...recipe.evolution, enabled: false },
  });
}

function sourceFromRecipe(recipe) {
  if (recipe.base?.kind === 'color-journey') return withEvolutionDisabled(cloneRecipe(recipe));
  const stateful = PATTERN_LAB_GENERATOR_IDS.includes(recipe.base?.kind);
  const source = recipeFromPattern(stateful ? 'aurora' : recipe.base.patternId, {
    ...(Array.isArray(recipe.sourcePalette) ? { palette: recipe.sourcePalette } : {}),
  });
  return withEvolutionDisabled({
    ...source,
    id: recipe.id,
    name: recipe.name,
    sourcePalette: cloneRecipe(recipe.sourcePalette || source.palette),
    ...(stateful ? {
      base: {
        ...cloneRecipe(recipe.base),
        params: { ...cloneRecipe(recipe.base.params || {}), advanced: {} },
      },
    } : {}),
  });
}

function validateImportDocument(value) {
  const errors = [];
  const add = (path, message) => {
    if (errors.length < 4) errors.push(`${path}: ${message}`);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add('$', 'must be a recipe object');
    return errors;
  }
  if (![1, PATTERN_LAB_RECIPE_VERSION].includes(Number(value.version))) {
    add('$.version', `must be 1 or ${PATTERN_LAB_RECIPE_VERSION}`);
  }
  if (typeof value.id !== 'string' || !value.id.trim()) add('$.id', 'must be a non-empty string');
  if (!isBuiltInPattern(value.base?.patternId)) add('$.base.patternId', 'must name a built-in Lightweaver pattern');
  if (!PATTERN_LAB_EVOLUTION_CHARACTERS.includes(value.evolution?.character)) {
    add('$.evolution.character', 'must be one of the six supported characters');
  }
  if (!Array.isArray(value.layers) || value.layers.length > 3) {
    add('$.layers', 'must contain at most 3 layers');
  } else {
    value.layers.forEach((layer, index) => {
      const path = `$.layers[${index}]`;
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
        add(path, 'must be a layer object');
        return;
      }
      if (typeof layer.id !== 'string' || !layer.id.trim()) add(`${path}.id`, 'must be a non-empty string');
      if (typeof layer.name !== 'string' || !layer.name.trim()) add(`${path}.name`, 'must be a non-empty string');
      if (!PATTERN_LAB_BLEND_MODES.includes(layer.blendMode)) add(`${path}.blendMode`, 'must be a supported blend mode');
      if (!Number.isFinite(Number(layer.opacity)) || Number(layer.opacity) < 0 || Number(layer.opacity) > 1) {
        add(`${path}.opacity`, 'must be between 0 and 1');
      }
    });
  }
  if (Array.isArray(value.targets) && value.targets.length > 64) add('$.targets', 'must contain at most 64 targets');
  if (Array.isArray(value.requirements) && value.requirements.length > 64) add('$.requirements', 'must contain at most 64 entries');
  if (Array.isArray(value.provenance) && value.provenance.length > 64) add('$.provenance', 'must contain at most 64 entries');
  if (value.base?.params && Object.keys(value.base.params).length > 64) add('$.base.params', 'must contain at most 64 parameters');
  if (!Array.isArray(value.palette) || value.palette.length < 2 || value.palette.length > 8) add('$.palette', 'must contain 2 to 8 colors');
  if (!Number.isFinite(Number(value.evolution?.durationSeconds))
    || Number(value.evolution.durationSeconds) < 300
    || Number(value.evolution.durationSeconds) > 900) {
    add('$.evolution.durationSeconds', 'must be between 300 and 900');
  }
  if (!Number.isFinite(Number(value.evolution?.change))
    || Number(value.evolution.change) < 0
    || Number(value.evolution.change) > 1) {
    add('$.evolution.change', 'must be between 0 and 1');
  }

  let nodes = 0;
  const stack = [[value, 0]];
  while (stack.length && errors.length < 4) {
    const [current, depth] = stack.pop();
    nodes += 1;
    if (nodes > MAX_IMPORT_NODES) {
      add('$', `must contain at most ${MAX_IMPORT_NODES} values`);
      break;
    }
    if (depth > MAX_IMPORT_DEPTH) {
      add('$', `must not exceed ${MAX_IMPORT_DEPTH} levels`);
      break;
    }
    if (current && typeof current === 'object') {
      for (const nested of Object.values(current)) stack.push([nested, depth + 1]);
    } else if (typeof current === 'string' && current.length > 20000) {
      add('$', 'contains a string that is too long');
      break;
    }
  }
  return errors;
}

function useMobileDrawer() {
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 640px)');
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return mobile;
}

function safeFilename(name) {
  const slug = String(name || 'pattern-lab-recipe')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'pattern-lab-recipe'}.lwrecipe.json`;
}

function SculpturePlaceholder() {
  return (
    <svg className="plab-sculpture" viewBox="0 0 640 420" aria-hidden="true" focusable="false">
      <circle className="plab-orbit" cx="320" cy="210" r="164" />
      <circle className="plab-orbit plab-orbit-inner" cx="320" cy="210" r="92" />
      <path className="plab-line" d="M320 45C353 115 443 123 480 210C413 230 397 322 320 375C287 305 197 297 160 210C227 190 243 98 320 45Z" />
      <path className="plab-line plab-line-secondary" d="M160 210C231 246 238 337 320 375C356 304 447 297 480 210C409 174 402 83 320 45C284 116 193 123 160 210Z" />
      <circle className="plab-node" cx="320" cy="45" r="5" />
      <circle className="plab-node" cx="480" cy="210" r="5" />
      <circle className="plab-node" cx="320" cy="375" r="5" />
      <circle className="plab-node" cx="160" cy="210" r="5" />
    </svg>
  );
}

export default function PatternLabScreen({
  onSaveProject,
  onInstallExpressionScene,
  expressionInstallationReceipt,
  onStartExpressionScenePreview,
  expressionPreviewContextKey,
  active = true,
}) {
  const project = useProject();
  const liveAudio = useLiveAudioBands();
  const projectRef = useRef(project);
  projectRef.current = project;
  const { workspaceAssets, resolveWorkspaceAssetConflict } = useCloudLibrary();
  const [patterns, setPatterns] = useState([]);
  const [sceneEditorOpen, setSceneEditorOpen] = useState(false);
  const importRef = useRef(null);
  const drawerRef = useRef(null);
  const previewStageRef = useRef(null);
  const drawerTriggerRef = useRef(null);
  const drawerCloseRef = useRef(null);
  const sheetScrollRef = useRef(null);
  const screenRef = useRef(null);
  const workspaceRef = useRef(null);
  const sheetDragMovedRef = useRef(false);
  const runtimeToolsRef = useRef(null);
  // Autoload from hash / project look runs once when the workspace is ready.
  // A ref (not draft in the dependency list) keeps a later owner clear from
  // re-triggering a project-look load over their empty session.
  const didAutoloadRef = useRef(false);
  const [sourceRecipe, setSourceRecipe] = useState(null);
  const [draft, setDraft] = useState(null);
  const latestDraftRef = useRef(draft);
  const latestProjectIdRef = useRef(project.projectId);
  const openSequenceRequestRef = useRef(0);
  latestDraftRef.current = draft;
  latestProjectIdRef.current = project.projectId;
  const [previewTime, setPreviewTime] = useState(0);
  // Open already playing (patternlab-rebuild.md Phase 1: "the preview never
  // pauses itself"). Default true unconditionally, not conditionally on
  // previewRecipe existing yet: the animation effect below already gates on
  // `!playing || !previewRecipe`, so `playing: true` with no recipe is inert
  // (nothing to animate, Play button stays disabled). The moment a recipe
  // appears — choosePattern, openDraft, importRecipe, useDraftVariant — this
  // flag is already true, so the preview starts moving with no extra
  // setPlaying(true) call and no chance of a race between "recipe arrived"
  // and "start playing" firing in the wrong order.
  const [playing, setPlaying] = useState(true);
  const [auditionStopId, setAuditionStopId] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [draftState, setDraftState] = useState('loading');
  const [message, setMessage] = useState('');
  const [targetWarning, setTargetWarning] = useState('');
  const [importErrors, setImportErrors] = useState([]);
  // One level of undo, deliberately not a history stack.
  //
  // It covers the three things that can destroy work the owner cannot get
  // back by moving a slider: choosing a different base pattern (which
  // rebuilds the draft from scratch and discards every edit), opening a
  // saved draft over an edited one, and deleting or replacing a saved
  // draft. It does NOT cover individual control moves — those are visible,
  // reversible by hand, and a stack of them is a different feature.
  //
  // It does not expire on a timer. A toast that vanishes after four seconds
  // is not an undo, it is a lottery: the owner who looked away at the wrong
  // moment is exactly the one who needed it. The entry stays until it is
  // used, dismissed, or superseded by the next undoable act.
  const [undoEntry, setUndoEntry] = useState(null);
  // The phone control sheet is a three-detent sheet, not a fixed 82%-tall
  // modal drawer (todo/plans/patternlab-rebuild.md §5, §7 Phase 2). The owner
  // could not "get real tangible designs or play" because reaching any slider
  // meant opening a sheet that covered the artwork AND marked the preview
  // `inert` — you could move a control or watch the art, never both.
  //
  //   closed — off screen, aria-hidden + inert (unchanged; this is what
  //            `openControls()` in tests/helpers/pattern-lab.ts opens).
  //   peek   — the play strip: the sliders sit under a live, fully visible,
  //            NON-inert preview. This is where a pattern choice lands you.
  //   half   — same non-modal contract, taller, for the depth controls.
  //   full   — the browser/library/save view. The only detent allowed to be
  //            modal, because at that height the artwork is behind the sheet
  //            anyway and a focus trap is then the honest behaviour.
  const [sheetDetent, setSheetDetent] = useState('closed');
  const [activeWorkflowStep, setActiveWorkflowStep] = useState(0);
  // Which step the ladder holds OPEN, which is not always the step the toolbar
  // is highlighting. Saving a draft moves the band to Save (step 3), and Save
  // is a library plus an action bar rather than a step with a body — so
  // following the band there would collapse Choose, Sculpt AND Evolve and
  // leave the inspector showing three headings and nothing else. It keeps the
  // last content step instead, so saving does not take away what you were
  // working on.
  const [openInspectorStep, setOpenInspectorStep] = useState(0);
  // Piece or strip. Two views of one frame: the artwork as the room sees it,
  // or the same lights straightened into the order the card addresses them.
  const [previewView, setPreviewView] = useState('piece');
  // Whether the preview is currently telling the owner it could not render.
  // In that state the stage is an error with a Retry, and offering Piece /
  // Strip beneath it is noise stacked on a problem — worse, the row sat in the
  // same corner of the screen as the retry control.
  const [previewFailed, setPreviewFailed] = useState(false);
  useEffect(() => {
    if (activeWorkflowStep >= 0 && activeWorkflowStep <= 2) setOpenInspectorStep(activeWorkflowStep);
  }, [activeWorkflowStep]);
  const [instrumentResponse, setInstrumentResponse] = useState({
    sequence: 0,
    kind: null,
    step: 0,
    patternSequence: 0,
  });
  // Which tile the owner just tapped and has not seen a frame from yet.
  //
  // Choosing a pattern used to acknowledge nothing at all until the first frame
  // landed, so a tap on a phone read as "the screen ignored me" and the natural
  // response was to tap again, and again — which is what made a healthy renderer
  // look like a crashing one. This is feedback ONLY: the tiles stay pressable, no
  // overlay, no disabled state, because the renderer is latest-wins by design and
  // switching fast is safe. A blocking spinner would fight the design and feel
  // slower than the thing it is reporting on.
  const [pendingPatternId, setPendingPatternId] = useState(null);
  const [previewFrameSignals, setPreviewFrameSignals] = useState({
    recipeId: null,
    frameObserved: false,
    sampledPixelCount: null,
    blackPixelCount: null,
  });
  const [creativeVariations, setCreativeVariations] = useState([]);
  const [rehearsal, setRehearsal] = useState(false);
  const [livePreviewEnabled, setLivePreviewEnabled] = useState(false);
  const [workingCopyError, setWorkingCopyError] = useState('');
  const [pendingProjectSave, setPendingProjectSave] = useState(null);
  const [projectActionBusy, setProjectActionBusy] = useState(false);
  const mobileDrawer = useMobileDrawer();
  const drawerOpen = sheetDetent !== 'closed';
  // Modal-ness is a property of ONE detent, not of "the drawer is open".
  // Everything downstream — the preview's `inert`, the dismiss backdrop, the
  // focus trap, aria-modal — keys off this single flag so they cannot drift
  // apart into a sheet that traps focus without a backdrop, or dims the
  // screen without disabling it.
  const sheetModal = mobileDrawer && sheetDetent === 'full';
  const previewBaseSupport = draft?.layers?.length ? patternLabLayerBaseSupport(draft) : { supported: true, message: '' };
  const previewTargetValidation = draft?.base?.sectionMix ? validatePatternLabLayerTargets(draft, {
    sectionTargets: project.sectionTargets, strips: project.strips, compiledWiring: project.compiledWiring,
  }) : { valid: true };
  const previewRecipe = previewBaseSupport.supported && previewTargetValidation.valid ? draft : null;
  const previewDuration = draft?.journey?.stops?.reduce(
    (total, stop) => total + Number(stop.holdMs || 0) + Number(stop.fadeMs || 0),
    0,
  ) / 1000 || draft?.evolution?.durationSeconds || 600;

  useEffect(() => {
    if (!workspaceAssets.ready) return;
    setPatterns(listPatterns());
    const state = readPatternLabDraftState();
    setDrafts(state.drafts);
    setDraftState(state.status === 'empty' || state.status === 'restored' ? 'ready' : state.status);
  }, [workspaceAssets.generation, workspaceAssets.ready]);

  // Open Lab on the current look (hash patternId, else project defaultLook)
  // once the workspace is ready and this session has no working draft yet.
  // Mirrors choosePattern's source+draft build without undo — there is no
  // previous Lab work to recover on first open.
  useEffect(() => {
    if (!workspaceAssets.ready || didAutoloadRef.current) return;
    didAutoloadRef.current = true;
    if (draft) return;

    const handoff = consumePatternLabEditHandoff(project.projectId);
    const handoffRecipe = handoff ? recipeFromLook(handoff, { palette: project.palette }) : null;
    const recovered = handoffRecipe ? null : readPatternEditSession(project.projectId, 'lab');
    let recipe = handoffRecipe;
    let selected;
    if (recipe) {
      selected = handoff?.patternLabRecipe
        ? normalizePatternLabRecipe(recipe)
        : withEvolutionDisabled(recipe);
    } else if (recovered?.recipe) {
      try {
        selected = normalizePatternLabRecipe(recovered.recipe);
        recipe = selected;
      } catch {}
    }
    const params = new URLSearchParams(window.location.hash.slice(1));
    const hashPatternId = String(params.get('patternId') || '').trim();
    if (!selected && hashPatternId) {
      recipe = recipeFromLook({ patternId: hashPatternId }, { palette: project.palette });
      if (recipe) selected = withEvolutionDisabled(recipe);
    }
    if (!selected) {
      const journey = createSlowColorDriftJourney();
      selected = createPatternLabRecipe({
        name: 'Amber violet drift',
        base: { kind: 'color-journey', id: 'slow-color-drift', params: {} },
        journey,
        palette: journey.stops.map(stop => stop.color),
        evolution: { enabled: false },
      });
      recipe = selected;
    }
    const source = recovered?.sourceRecipe
      ? normalizePatternLabRecipe(recovered.sourceRecipe)
      : { ...selected, sourcePalette: cloneRecipe(selected.sourcePalette || selected.palette) };
    setPendingPatternId(String(recipe.base?.patternId || hashPatternId || ''));
    setSourceRecipe(source);
    setDraft(cloneRecipe(selected));
    setPreviewTime(Number(recovered?.previewTime) || 0);
    setMessage(recovered?.recipe ? 'Recovered your unsaved Lab work.' : '');
    setImportErrors([]);
    setActiveWorkflowStep(selected.base?.kind === 'color-journey' ? 1 : 0);
    setInstrumentResponse(current => ({
      sequence: current.sequence + 1,
      kind: 'pattern',
      step: 0,
      patternSequence: current.patternSequence + 1,
    }));
    if (mobileDrawer) {
      setSheetDetent('peek');
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const heading = document.getElementById('plab-sculpt-heading');
        const section = heading?.closest('.plab-control-section') || heading;
        section?.scrollIntoView({ block: 'start' });
        heading?.focus({ preventScroll: true });
      }));
    }
  }, [
    workspaceAssets.ready,
    draft,
    mobileDrawer,
    project.palette,
    project.projectId,
    project.standaloneController?.defaultLook,
  ]);

  // Looks keeps Lab loaded behind the Choose and Stacks tabs, so the first-
  // mount autoload above runs once. When the owner comes back to Lab with a
  // new "Sculpt in Lab" from Choose, take that handoff too, and keep the work
  // it replaces one Undo away.
  const wasActiveRef = useRef(active);
  useEffect(() => {
    const cameBack = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!cameBack || !didAutoloadRef.current || !workspaceAssets.ready) return;
    const handoff = consumePatternLabEditHandoff(project.projectId);
    if (!handoff) return;
    const recipe = recipeFromLook(handoff, { palette: project.palette });
    if (!recipe) return;
    const selected = handoff.patternLabRecipe ? normalizePatternLabRecipe(recipe) : withEvolutionDisabled(recipe);
    const previous = captureWorkingState();
    setPendingPatternId(String(recipe.base?.patternId || ''));
    setSourceRecipe({ ...selected, sourcePalette: cloneRecipe(selected.sourcePalette || selected.palette) });
    setDraft(cloneRecipe(selected));
    setPreviewTime(0);
    setActiveWorkflowStep(selected.base?.kind === 'color-journey' ? 1 : 0);
    offerWorkingStateUndo(previous ? `Opened ${sanitizeDraftName(selected.name)} from Choose. Your work on ${sanitizeDraftName(previous.draft.name)} was set aside.` : '', previous);
  }, [active, workspaceAssets.ready, project.projectId, project.palette]);

  useEffect(() => {
    if (!draft || !workspaceAssets.ready) return;
    const result = writePatternEditSession(project.projectId, 'lab', {
      recipe: draft,
      sourceRecipe,
      previewTime,
    });
    setWorkingCopyError(result.ok ? '' : result.error);
  }, [draft, project.projectId, sourceRecipe, workspaceAssets.ready]);

  useEffect(() => {
    if (!pendingProjectSave) return;
    const saved = project.flushProjectAutosave();
    if (!saved) {
      const failure = {
        ok: false,
        message: 'The look changed in this tab, but the project could not be saved in this browser.',
      };
      setMessage(failure.message);
      setPendingProjectSave(null);
      pendingProjectSave.resolve(failure);
      return;
    }
    clearPatternEditSession(project.projectId, 'patterns');
    const result = { ok: true, message: pendingProjectSave.message };
    setMessage(result.message);
    const navigateAfter = pendingProjectSave.navigateAfter;
    setPendingProjectSave(null);
    pendingProjectSave.resolve(result);
    if (navigateAfter) window.location.hash = '#screen=pattern';
  }, [pendingProjectSave, project.projectId, project.standaloneController, project.flushProjectAutosave]);

  useEffect(() => {
    if (!active || !playing || !previewRecipe) return undefined;
    let frame = 0;
    let lastCommit = performance.now();
    const advance = now => {
      if (now - lastCommit >= 30) {
        const elapsed = Math.min((now - lastCommit) / 1000, 0.1);
        setPreviewTime(current => (current + elapsed * (rehearsal ? 12 : 1)) % previewDuration);
        lastCommit = now;
      }
      frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [active, playing, previewDuration, rehearsal, Boolean(previewRecipe)]);

  useEffect(() => {
    if (!mobileDrawer || !drawerOpen) return undefined;
    // Reopening starts at the top of the control column. Before this, the
    // sheet reappeared wherever it was last scrolled to — usually deep in the
    // diagnostics accordion — so "open controls" showed a random slice of the
    // screen instead of the pattern browser. Deliberately keyed on
    // closed -> open only (`drawerOpen`), so moving between detents keeps the
    // owner's scroll position.
    if (sheetScrollRef.current) sheetScrollRef.current.scrollTop = 0;
    drawerCloseRef.current?.focus();
    const closeOnEscape = event => {
      if (event.key === 'Escape') closeDrawer();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [drawerOpen, mobileDrawer]);

  // The control sheet is anchored to the viewport, but the artwork it must
  // not cover ends at the workspace's bottom edge — the Studio status bar
  // sits between the two. Publish that measured strip so the CSS can shrink
  // the preview by the OVERLAP rather than by the sheet's whole height; the
  // naive version leaves a phone with a 0px-tall stage.
  useEffect(() => {
    if (!mobileDrawer) {
      screenRef.current?.style.removeProperty('--plab-sheet-gap');
      return undefined;
    }
    const measure = () => {
      const workspace = workspaceRef.current;
      const screen = screenRef.current;
      if (!workspace || !screen) return;
      const gap = Math.max(0, Math.round(window.innerHeight - workspace.getBoundingClientRect().bottom));
      screen.style.setProperty('--plab-sheet-gap', `${gap}px`);
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, [mobileDrawer, sheetDetent, draftState]);

  const geometry = useMemo(() => ({
    strips: project.strips.map(strip => {
      const { patternId: _patternId, compiledFn: _compiledFn, patternFn: _patternFn, ...geometryStrip } = strip;
      return { ...geometryStrip, patternId: null };
    }),
    viewBox: project.viewBox,
    svgText: project.svgText,
    hidden: project.hidden,
    bpm: project.bpm,
    gammaEnabled: project.gammaEnabled,
    gammaValue: project.gammaValue,
    symSettings: project.symSettings,
    motionSmoothing: project.motionSmoothing,
    sectionTargets: project.sectionTargets,
    symmetry: project.layoutSymmetry,
    sidesMirrored: project.sidesMirrored,
  }), [
    project.layoutSymmetry,
    project.sidesMirrored,
    project.strips,
    project.viewBox,
    project.svgText,
    project.hidden,
    project.bpm,
    project.gammaEnabled,
    project.gammaValue,
    project.symSettings,
    project.motionSmoothing,
    project.sectionTargets,
  ]);

  const editAreas = useMemo(() => resolvePatternLabEditAreas({
    sectionTargets: project.sectionTargets,
    strips: project.strips,
    compiledWiring: project.compiledWiring,
  }), [project.compiledWiring, project.sectionTargets, project.strips]);
  const sectionState = useMemo(
    () => draft ? resolvePatternLabSectionState(draft, editAreas) : null,
    [draft, editAreas],
  );
  const layerTargetValidation = useMemo(() => draft ? validatePatternLabLayerTargets(draft, {
    sectionTargets: project.sectionTargets,
    strips: project.strips,
    compiledWiring: project.compiledWiring,
  }) : { valid: true, issues: [], message: '' }, [draft, project.sectionTargets, project.strips, project.compiledWiring]);
  const selectedStripIds = useMemo(
    () => sectionState?.scoped && sectionState.resolved ? new Set(sectionState.area.stripIds) : null,
    [sectionState],
  );

  // The strip view is the same geometry with the lights moved onto a line, so
  // the preview renders it through exactly the same path as the piece — one
  // renderer, one frame, two arrangements.
  const shownGeometry = useMemo(
    () => (previewView === 'strip' ? flattenToStripView(geometry) : geometry),
    [previewView, geometry],
  );

  useEffect(() => {
    const root = previewStageRef.current;
    const recipeId = previewRecipe?.id ?? null;
    setPreviewFrameSignals({
      recipeId,
      frameObserved: false,
      sampledPixelCount: null,
      blackPixelCount: null,
    });
    if (!root || !recipeId) return undefined;

    const scratch = document.createElement('canvas');
    scratch.width = 64;
    scratch.height = 64;
    const context = scratch.getContext('2d', { willReadFrequently: true });
    let timeout = 0;
    let disposed = false;
    let remainingAttempts = 4;

    const inspect = () => {
      timeout = 0;
      if (disposed || !context) return;
      const preview = root.querySelector('[data-testid="pattern-lab-mapped-preview"]');
      const canvas = preview?.querySelector('canvas');
      const glowCanvas = canvas?._glow;
      const sampledPixelCount = visibleGeometryPixelCount(geometry);
      if (!glowCanvas?.width || !glowCanvas?.height || sampledPixelCount === null) {
        if (remainingAttempts > 0) {
          remainingAttempts -= 1;
          timeout = window.setTimeout(inspect, 320);
        }
        return;
      }
      try {
        context.clearRect(0, 0, scratch.width, scratch.height);
        context.drawImage(glowCanvas, 0, 0, scratch.width, scratch.height);
        const pixels = context.getImageData(0, 0, scratch.width, scratch.height).data;
        let hasVisibleOutput = false;
        for (let index = 0; index < pixels.length; index += 4) {
          if (pixels[index] > 0 || pixels[index + 1] > 0 || pixels[index + 2] > 0) {
            hasVisibleOutput = true;
            break;
          }
        }
        setPreviewFrameSignals(current => {
          if (current.recipeId === recipeId && current.sampledPixelCount !== null) return current;
          const next = {
            recipeId,
            frameObserved: true,
            sampledPixelCount,
            blackPixelCount: hasVisibleOutput ? null : sampledPixelCount,
          };
          return current.recipeId === next.recipeId
            && current.frameObserved === next.frameObserved
            && current.sampledPixelCount === next.sampledPixelCount
            && current.blackPixelCount === next.blackPixelCount
            ? current
            : next;
        });
      } catch {
        // Canvas telemetry is optional. Leave the frame signals unknown when
        // the browser refuses a pixel read rather than inventing a cause.
      }
    };
    const scheduleInspection = () => {
      if (timeout) return;
      timeout = window.setTimeout(inspect, 320);
    };
    const observer = new MutationObserver(scheduleInspection);
    observer.observe(root, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-worker-frame-id', 'data-worker-state'],
    });
    scheduleInspection();
    return () => {
      disposed = true;
      observer.disconnect();
      window.clearTimeout(timeout);
    };
    // Keyed on the recipe's ID, not the recipe object. The body reads
    // nothing else off it, and now that the design's name is an editable
    // field, an object-identity dependency would tear down and restart this
    // canvas telemetry on every keystroke of a rename — resetting the
    // darkness signals that "Why is this dark?" reads from, for a change
    // that cannot affect a single pixel.
  }, [geometry, previewRecipe?.id]);

  const runtimeMetrics = useMemo(
    () => draft ? runtimeMetricsFor(draft, geometry) : null,
    [draft, geometry],
  );
  const compatibility = useMemo(
    () => draft ? compatibilityFor(draft, geometry, project, {
      allowSectionLookHandoff: sectionState?.scoped && sectionState.supported,
    }) : null,
    [draft, geometry, project, sectionState],
  );
  const handoffIdentity = useMemo(
    () => draft ? prospectivePatternLabLookIdentity(draft, project.standaloneController) : null,
    [draft, project.standaloneController],
  );
  // "Has this exact design already been kept?" is the whole question the
  // save row turns on, and it is answered by the stored list, not by a flag
  // the screen carries around and can get wrong after a reload.
  const saveOptions = useMemo(() => (draft ? describeSaveOptions(draft, drafts) : null), [draft, drafts]);
  const creativeSavedVersion = draft ? drafts.find(saved => saved.id === draft.id) : null;
  const creativeSaveState = workingCopyError
    ? 'error'
    : creativeSavedVersion && JSON.stringify(creativeSavedVersion) === JSON.stringify(draft)
      ? 'saved'
      : 'unsaved';
  const diagnosticMasterBrightness = draft ? previewMasterBrightness(draft, previewTime) : 1;
  const diagnosticFrameSignals = previewFrameSignals.recipeId === draft?.id
    ? previewFrameSignals
    : { frameObserved: false, sampledPixelCount: null, blackPixelCount: null };
  const diagnostics = useMemo(() => (
    draft
      && Number.isSafeInteger(runtimeMetrics?.stateBytes)
      && Number.isSafeInteger(runtimeMetrics?.framebufferBytes)
  ) ? createPatternLabDiagnosticsSnapshot({
    paused: !playing,
    frameIndex: Math.round(previewTime * PATTERN_LAB_PREVIEW_FPS),
    coordinates: mappedCoordinate(geometry),
    fps: PATTERN_LAB_PREVIEW_FPS,
    frameTimeMs: 1000 / PATTERN_LAB_PREVIEW_FPS,
    stateBytes: runtimeMetrics?.stateBytes,
    framebufferBytes: runtimeMetrics?.framebufferBytes,
    state: {
      recipeId: draft.id,
      seed: draft.seed,
      evolution: draft.evolution?.character,
      signals: {
        frameObserved: diagnosticFrameSignals.frameObserved,
        blackPixelCount: diagnosticFrameSignals.blackPixelCount ?? 'unknown',
        invalidOutputCount: 'unknown',
        gammaInput: project.gammaEnabled ? 'unknown' : 'not-enabled',
        powerLimited: 'unknown',
        maskAlpha: (draft.layers || []).some(layer => layer?.mask) ? 'unknown' : 'not-present',
        zeroOpacityLayerCount: (draft.layers || []).filter(layer => Number(layer?.opacity) <= 0.01).length,
      },
    },
    darkness: {
      brightness: diagnosticMasterBrightness,
      allStripBrightnessZero: allVisibleStripBrightnessZero(geometry, diagnosticMasterBrightness),
      frameObserved: diagnosticFrameSignals.frameObserved,
      sampledPixelCount: diagnosticFrameSignals.sampledPixelCount,
      blackPixelCount: diagnosticFrameSignals.blackPixelCount,
      targetMatched: sectionState?.resolved === true,
    },
  }) : null, [
    diagnosticFrameSignals,
    diagnosticMasterBrightness,
    draft,
    geometry,
    playing,
    previewTime,
    project.gammaEnabled,
    runtimeMetrics,
    sectionState,
  ]);

  function signalInstrumentResponse(step, kind = 'control') {
    setActiveWorkflowStep(step);
    setInstrumentResponse(current => ({
      sequence: current.sequence + 1,
      kind,
      step,
      patternSequence: current.patternSequence + (kind === 'pattern' ? 1 : 0),
    }));
  }

  function activateInspectorStep(event) {
    // Headings are exempt, on both the pointer and the focus path. Once only
    // the open step shows its body, changing the step from a heading re-flows
    // the column while the press is still in progress — pressing the Long
    // Evolution checkbox in Evolve's heading opened Evolve, which moved the
    // checkbox out from under the pointer, so the toggle never flipped.
    // Opening a step is what the heading's own button is for; this handler is
    // for the controls INSIDE a body, where working in them genuinely does
    // mean that step is the one in hand.
    if (event.target.closest?.('.plab-compact-step-heading')) return;
    const section = event.target.closest?.('[data-workflow-step]');
    const step = Number(section?.dataset.workflowStep);
    if (Number.isInteger(step) && step >= 0 && step <= 2) setActiveWorkflowStep(step);
  }

  function refreshDrafts() {
    const state = readPatternLabDraftState();
    setDrafts(state.drafts);
    setDraftState(state.status === 'empty' || state.status === 'restored' ? 'ready' : state.status);
    return state.drafts;
  }

  // A snapshot of everything the working area holds, taken BEFORE something
  // replaces it. Restoring it puts the owner back exactly where they were,
  // including where they were in the evolution timeline.
  function captureWorkingState() {
    if (!draft) return null;
    return {
      draft: cloneRecipe(draft),
      sourceRecipe: sourceRecipe ? cloneRecipe(sourceRecipe) : null,
      previewTime,
    };
  }

  function offerUndo(label, restore) {
    setUndoEntry({ label, restore });
  }

  function offerWorkingStateUndo(label, snapshot) {
    if (!snapshot) {
      setUndoEntry(null);
      return;
    }
    offerUndo(label, () => {
      setSourceRecipe(snapshot.sourceRecipe);
      setDraft(cloneRecipe(snapshot.draft));
      setPreviewTime(snapshot.previewTime);
      setMessage(`Back to ${sanitizeDraftName(snapshot.draft.name)}.`);
      setUndoEntry(null);
    });
  }

  function runUndo() {
    const entry = undoEntry;
    if (!entry) return;
    setUndoEntry(null);
    try {
      entry.restore();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not undo that.');
    }
  }

  function renameDraft(value) {
    // Bound raw so the field behaves like a text field while typing — an
    // empty box mid-edit is normal, and the fallback is applied on blur and
    // again at save, never mid-keystroke.
    setDraft(current => (current ? { ...current, name: String(value).slice(0, MAX_DRAFT_NAME_LENGTH) } : current));
    setMessage('');
  }

  function settleDraftName() {
    setDraft(current => (current
      ? { ...current, name: sanitizeDraftName(current.name, sourceRecipe?.name || 'Untitled design') }
      : current));
  }

  // A frame drew, or the render failed for a reason the owner can see. Either way
  // the tap has been answered and the tile stops saying it is working.
  function handlePreviewRenderStatus(status) {
    if (status?.hasFrame || status?.failure) setPendingPatternId(null);
    setPreviewFailed(Boolean(status?.failure));
    if (status?.hasFrame && status?.recipeId && Number.isSafeInteger(status.sampledPixelCount)) {
      setPreviewFrameSignals(current => {
        const next = {
          recipeId: status.recipeId,
          frameObserved: true,
          sampledPixelCount: status.sampledPixelCount,
          blackPixelCount: Number.isSafeInteger(status.blackPixelCount) ? status.blackPixelCount : null,
        };
        return current.recipeId === next.recipeId
          && current.frameObserved === next.frameObserved
          && current.sampledPixelCount === next.sampledPixelCount
          && current.blackPixelCount === next.blackPixelCount
          ? current
          : next;
      });
    }
  }

  function choosePattern(patternId) {
    setAuditionStopId(null);
    if (!patternId) {
      setPendingPatternId(null);
      setSourceRecipe(null);
      setDraft(null);
      setActiveWorkflowStep(0);
      return;
    }
    const generatorId = patternId.startsWith('generator:') ? patternId.slice('generator:'.length) : '';
    const stateful = PATTERN_LAB_GENERATOR_IDS.includes(generatorId);
    const selected = stateful
      ? withEvolutionDisabled({
          ...recipeFromPattern('aurora', { palette: project.palette }),
          name: GENERATOR_NAMES[generatorId],
          base: { kind: generatorId, patternId: 'aurora', params: { advanced: {} } },
        })
      : withEvolutionDisabled(recipeFromPattern(patternId, { palette: project.palette }));
    const source = { ...selected, sourcePalette: cloneRecipe(selected.palette) };
    const replacement = draft && sectionState?.scoped
      ? replacePatternLabSectionBase(draft, source, editAreas)
      : { ok: true, recipe: source };
    if (!replacement.ok) {
      setPendingPatternId(null);
      setTargetWarning(replacement.message);
      setMessage(replacement.message);
      return;
    }
    const nextRecipe = replacement.recipe;
    setTargetWarning('');
    // Choosing a base pattern rebuilds the draft from scratch — every
    // slider, knob and colour move on the previous one is gone. That is the
    // single most expensive silent loss on this screen, so it is the case
    // undo exists for first.
    const previous = captureWorkingState();
    offerWorkingStateUndo(
      previous
        ? `Switched to ${sanitizeDraftName(selected.name)}. Your work on ${sanitizeDraftName(previous.draft.name)} was set aside.`
        : '',
      previous,
    );
    setPendingPatternId(patternId);
    setSourceRecipe(sourceFromRecipe(nextRecipe));
    setDraft(cloneRecipe(nextRecipe));
    setPreviewTime(0);
    setMessage('');
    setImportErrors([]);
    signalInstrumentResponse(0, 'pattern');
    settleSheetOnSculpt();
  }

  function selectEditArea(nextTargetId) {
    if (!draft || nextTargetId === sectionState?.selectedTargetId) return;
    const result = retargetPatternLabRecipe(draft, nextTargetId, editAreas);
    if (!result.ok) {
      setTargetWarning(result.message);
      setMessage(result.message);
      return;
    }
    setTargetWarning('');
    setDraft(result.recipe);
    setPreviewTime(0);
    setAuditionStopId(null);
    setLivePreviewEnabled(false);
    setMessage(nextTargetId === PATTERN_LAB_WHOLE_PIECE_ID
      ? 'Editing the whole piece.'
      : `Editing ${editAreas.find(area => area.id === nextTargetId)?.label || 'the selected area'}. Other areas stay unchanged.`);
  }

  function selectArtworkStrip(stripId) {
    const area = editAreas.find(candidate => candidate.kind === 'section' && candidate.stripIds.includes(stripId));
    if (area) selectEditArea(area.id);
  }

  function startSlowColorDrift() {
    const previous = captureWorkingState();
    const journey = createSlowColorDriftJourney();
    const next = createPatternLabRecipe({
      name: 'Amber violet drift',
      base: { kind: 'color-journey', id: 'slow-color-drift', params: {} },
      journey,
      palette: journey.stops.map(stop => stop.color),
      evolution: { enabled: false },
    });
    offerWorkingStateUndo(previous ? `Started Slow color drift. Your work on ${sanitizeDraftName(previous.draft.name)} was set aside.` : '', previous);
    setSourceRecipe(cloneRecipe(next));
    setDraft(next);
    setCreativeVariations([]);
    setPreviewTime(0);
    setPlaying(true);
    setAuditionStopId(null);
    setMessage('');
    signalInstrumentResponse(0, 'pattern');
  }

  function holdColorStop(recipe, stopId) {
    const stops = recipe?.journey?.stops;
    if (!stopId || !Array.isArray(stops)) return;
    const stopIndex = stops.findIndex(stop => stop.id === stopId);
    if (stopIndex < 0) return;
    const stopStartMs = stops
      .slice(0, stopIndex)
      .reduce((total, stop) => total + stop.holdMs + stop.fadeMs, 0);
    setPreviewTime(stopStartMs / 1000);
    setPlaying(false);
    setAuditionStopId(stopId);
  }

  function changeCreativeRecipe(next, intent = null) {
    const normalized = normalizePatternLabRecipe(next);
    setDraft(normalized);
    if (intent?.previewStopId || auditionStopId) holdColorStop(normalized, intent?.previewStopId || auditionStopId);
    setCreativeVariations([]);
    setMessage('');
    signalInstrumentResponse(1);
  }

  function tryCreativeVariation() {
    if (!draft?.journey) return;
    setCreativeVariations(createColorJourneyVariations(draft));
  }

  function selectCreativeVariation(candidate) {
    const previous = captureWorkingState();
    const next = normalizePatternLabRecipe(applyColorJourneyVariation(draft, candidate));
    offerWorkingStateUndo(candidate.explanation, previous);
    setDraft(next);
    setCreativeVariations([]);
    setPreviewTime(0);
    setAuditionStopId(null);
    setMessage(candidate.explanation);
    signalInstrumentResponse(1);
  }

  function changeMacro(name, value) {
    setDraft(current => current ? { ...current, macros: { ...current.macros, [name]: value } } : current);
    setMessage('');
    signalInstrumentResponse(1);
  }

  function changePlayback(name, value) {
    setDraft(current => current ? { ...current, playback: { ...current.playback, [name]: value } } : current);
    setMessage('');
    signalInstrumentResponse(1);
  }

  function changeAdvanced(name, value) {
    setDraft(current => current ? {
      ...current,
      base: {
        ...current.base,
        params: {
          ...current.base.params,
          advanced: { ...current.base.params?.advanced, [name]: value },
        },
      },
    } : current);
    setMessage('');
    signalInstrumentResponse(1);
  }

  function changeParam(name, value) {
    setDraft(current => current ? {
      ...current,
      base: {
        ...current.base,
        params: { ...current.base.params, [name]: value },
      },
    } : current);
    setMessage('');
    signalInstrumentResponse(1);
  }

  function changePieceColor(hueDegrees) {
    setDraft(current => current ? { ...current, palette: shiftPaletteHue(current.palette, hueDegrees) } : current);
    setMessage('');
    signalInstrumentResponse(1);
  }

  function changeLayers(label, update) {
    if (!draft) return null;
    const previous = captureWorkingState();
    const next = update(draft);
    if (next === draft) return null;
    offerWorkingStateUndo(label, previous);
    setDraft(next);
    setMessage('');
    signalInstrumentResponse(1);
    return next;
  }

  function addLayer() {
    if (!draft) return null;
    const baseSupport = patternLabLayerBaseSupport(draft, editAreas);
    if (!baseSupport.supported) {
      setMessage(baseSupport.message);
      return null;
    }
    const scoped = sectionState?.scoped;
    const whole = scoped ? retargetPatternLabRecipe(draft, PATTERN_LAB_WHOLE_PIECE_ID, editAreas) : { ok: true, recipe: draft };
    if (!whole.ok) {
      setMessage(whole.message);
      return null;
    }
    const next = changeLayers(scoped ? 'Opened the whole look and added a layer.' : 'Added a layer.', () => addPatternLabLayer(whole.recipe, {
      patternId: whole.recipe.base?.kind === 'lightweaver-pattern' ? whole.recipe.base.patternId : 'aurora',
      areas: editAreas,
    }));
    if (scoped && next) setMessage('Editing the whole look. The section design was kept.');
    return next?.layers.at(-1)?.id || null;
  }

  function updateLayer(id, patch) {
    changeLayers('Changed a layer.', current => updatePatternLabLayer(current, id, patch));
  }

  function removeLayer(id) {
    changeLayers('Deleted a layer.', current => removePatternLabLayer(current, id));
  }

  function moveLayer(id, direction) {
    changeLayers('Changed layer order.', current => movePatternLabLayer(current, id, direction));
  }

  function changeEvolution(name, value) {
    setDraft(current => current ? { ...current, evolution: { ...current.evolution, [name]: value } } : current);
    if (name === 'durationSeconds') setPreviewTime(current => Math.min(current, value));
    setMessage('');
    signalInstrumentResponse(2);
  }

  function changeAudioAnalysis(analysis, requirement) {
    setDraft(current => {
      if (!current) return current;
      const requirements = (current.requirements || []).filter(item => (
        item?.capability !== OFFLINE_AUDIO_CAPABILITY
      ));
      if (!analysis || !requirement) {
        const { offlineAudio: _offlineAudio, ...withoutAudio } = current;
        return { ...withoutAudio, requirements };
      }
      return {
        ...current,
        offlineAudio: cloneRecipe(analysis),
        requirements: [...requirements, cloneRecipe(requirement)],
      };
    });
    setMessage('');
    signalInstrumentResponse(2);
  }

  function changePreviewTime(value) {
    setPreviewTime(value);
    signalInstrumentResponse(2);
  }

  function closeDrawer() {
    setSheetDetent('closed');
    requestAnimationFrame(() => drawerTriggerRef.current?.focus());
  }

  function toggleDrawer() {
    if (drawerOpen) closeDrawer();
    // "Controls" is the open-everything affordance: it lands on the browser,
    // the drafts and the save actions, which only exist at full height.
    else setSheetDetent('full');
  }

  // Choosing a pattern drops the sheet to the play strip: the artwork is back
  // in full view, still running, with Brightness / Speed / Color under it. No
  // gesture is needed to get from "I picked this" to "I can play with it".
  function settleSheetOnSculpt() {
    if (!mobileDrawer) return;
    setSheetDetent('peek');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const heading = document.getElementById('plab-sculpt-heading');
      const section = heading?.closest('.plab-control-section') || heading;
      section?.scrollIntoView({ block: 'start' });
      // Focus follows the sheet rather than staying on a tile that the peek
      // detent has just scrolled out of view — the non-modal replacement for
      // the focus trap, which only ran because the sheet used to be modal.
      heading?.focus({ preventScroll: true });
    }));
  }

  function detentForHeight(height) {
    const viewport = typeof window === 'undefined' ? 1 : (window.innerHeight || 1);
    const ratio = height / viewport;
    if (ratio < 0.58) return 'peek';
    if (ratio < 0.79) return 'half';
    return 'full';
  }

  // Changing detent must not throw away what the owner was looking at. The
  // sheet's content is one tall scroller, so a taller sheet reveals sections
  // ABOVE the current scroll position and pushes the sliders off the bottom
  // unless the top-most visible section is re-pinned to the top afterwards.
  function withSheetAnchor(mutate) {
    const scroller = sheetScrollRef.current;
    let anchor = null;
    if (scroller) {
      const top = scroller.getBoundingClientRect().top + 4;
      anchor = [...scroller.querySelectorAll('.plab-control-section, .plab-private-library')]
        .find(node => node.getBoundingClientRect().bottom > top) || null;
    }
    mutate();
    if (!anchor) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      anchor.scrollIntoView({ block: 'start' });
    }));
  }

  function cycleSheetDetent() {
    // A drag that actually moved already chose a detent; the trailing click
    // must not advance it again.
    if (sheetDragMovedRef.current) {
      sheetDragMovedRef.current = false;
      return;
    }
    withSheetAnchor(() => setSheetDetent(current => {
      if (current === 'closed') return current;
      if (current === 'peek') return 'half';
      return current === 'half' ? 'full' : 'peek';
    }));
  }

  function beginSheetDrag(event) {
    if (!mobileDrawer || !drawerRef.current || event.button > 0) return;
    const startY = event.clientY;
    const startHeight = drawerRef.current.getBoundingClientRect().height;
    sheetDragMovedRef.current = false;
    const move = moveEvent => {
      const delta = startY - moveEvent.clientY;
      if (!sheetDragMovedRef.current && Math.abs(delta) < 8) return;
      sheetDragMovedRef.current = true;
      const next = detentForHeight(startHeight + delta);
      withSheetAnchor(() => setSheetDetent(current => (current === 'closed' ? current : next)));
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }

  // The Choose step is the tile browser's search field, not a native
  // <select>, so "opening the picker" is just moving focus there — the tile
  // grid underneath is already visible, there is no dropdown to trigger.
  function openPatternPicker(target) {
    if (!target) return;
    target.scrollIntoView({ block: 'nearest' });
    target.focus({ preventScroll: true });
  }

  function openWorkflowStep(index) {
    setActiveWorkflowStep(index);
    if (index <= 2) setOpenInspectorStep(index);
    // Choose and Add to Looks own the browser/library and project action,
    // which need the full sheet. Sculpt and Evolve stay at the owner's current
    // detent so tapping either from the play strip does not swallow the art.
    if (mobileDrawer) {
      setSheetDetent(current => {
        if (index === 0 || index === 3) return 'full';
        // Sculpt and Evolve belong beside the live artwork. Preserve a sheet
        // the owner has already resized, but never make those steps modal just
        // because their heading was tapped after choosing a pattern.
        return current === 'closed' ? 'peek' : current;
      });
    }
    const targetId = [
      'plab-base-pattern',
      draft?.base?.kind === 'color-journey' ? 'plab-creative-heading' : 'plab-sculpt-heading',
      'plab-evolution-heading',
      'plab-add-to-patterns',
    ][index];
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = document.getElementById(targetId);
      if (index === 0) openPatternPicker(target);
      else {
        target?.scrollIntoView({ block: 'nearest' });
        target?.focus({ preventScroll: true });
      }
    }));
  }

  function trapDrawerFocus(event) {
    // A focus trap belongs to a modal, and only the full detent is modal.
    // At peek and half the sheet is a non-modal companion to a live preview:
    // Tab walks out of it into the play button and the artwork, which is the
    // whole point of the redesign.
    if (!sheetModal || event.key !== 'Tab') return;
    const focusable = [...drawerRef.current.querySelectorAll(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [href], [tabindex]:not([tabindex="-1"])',
    )].filter(element => element.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function useDraftVariant(variant, status) {
    if (!variant) return;
    const next = normalizePatternLabRecipe(cloneRecipe(variant));
    setDraft(next);
    setPreviewTime(0);
    setAuditionStopId(null);
    setMessage(`${status} ${next.name}. The source recipe is unchanged.`);
  }

  function simplifyForCard(variant) {
    useDraftVariant(variant, 'Created');
  }

  function removeUnsupportedFeatures(removals) {
    if (!draft || !Array.isArray(removals) || !removals.length) return;
    const variant = createPatternLabSimplificationVariant(draft, removals, {
      id: `${draft.id}-cleanup`,
      name: `${draft.name} — Cleanup variant`,
    });
    useDraftVariant(variant, 'Created');
  }

  function pauseDiagnostics(paused) {
    setPlaying(!paused);
  }

  function stepDiagnosticsFrame() {
    setPlaying(false);
    setPreviewTime(current => (current + (1 / PATTERN_LAB_PREVIEW_FPS)) % previewDuration);
  }

  function openDraft(saved) {
    const normalized = normalizePatternLabRecipe(saved);
    const previous = captureWorkingState();
    offerWorkingStateUndo(
      previous
        ? `Opened ${sanitizeDraftName(normalized.name)}. Your work on ${sanitizeDraftName(previous.draft.name)} was set aside.`
        : '',
      previous,
    );
    setSourceRecipe(sourceFromRecipe(normalized));
    setDraft(cloneRecipe(normalized));
    setPreviewTime(0);
    setAuditionStopId(null);
    setMessage(`Opened ${normalized.name}`);
    setImportErrors([]);
    setActiveWorkflowStep(1);
    settleSheetOnSculpt();
  }

  async function openSequenceAsset(asset) {
    const request = ++openSequenceRequestRef.current;
    const projectId = project.projectId;
    const priorDraft = draft;
    try {
      // A placed look opens back on the Layout artwork, linked to this
      // recording so "Save changes" updates it.
      if (asset?.source?.kind === 'placed-look') {
        const { setPlacedLookPreview } = await import('../components/layout/canvas/mirrorEcho.js');
        const { normalizePlacedLook } = await import('../lib/placedLook.js');
        setPlacedLookPreview(normalizePlacedLook(asset.source.payload), { savedAs: { id: asset.id, label: asset.label } });
        window.location.hash = '#screen=layout';
        return;
      }
      // A designed look opens back in Looks › Design, on the kept look it belongs to.
      if (asset?.source?.kind === 'designed-look') {
        const { setLookDesigner } = await import('../components/layout/canvas/lookDesignerStore.js');
        setLookDesigner({ pendingOpenKeptId: asset.manifest?.keptId || '' });
        window.location.hash = '#screen=look-design';
        return;
      }
      if (asset?.source?.kind === 'expression-scene') {
        const reopened = await resolveFlowRecordingScene(asset, projectRef.current.expressionScenes);
        if (request !== openSequenceRequestRef.current || latestProjectIdRef.current !== projectId) return;
        projectRef.current.setExpressionScenes(current => {
          const existing = current.scenes.find(scene => scene.id === reopened.scene.id);
          return {
            ...current,
            activeSceneId: reopened.scene.id,
            scenes: existing ? current.scenes : [...current.scenes, reopened.scene],
          };
        });
        setSceneEditorOpen(true);
        return;
      }
      const recovered = await recipeFromSequenceAsset(asset);
      if (request !== openSequenceRequestRef.current
        || latestProjectIdRef.current !== projectId
        || latestDraftRef.current !== priorDraft) return;
      if (!recovered) {
        setMessage('This recording cannot be reopened because its saved recipe does not match its verified manifest.');
        return;
      }
      openDraft(recovered);
      setMessage(`Opened the complete recipe for ${recovered.name}.`);
    } catch (error) {
      if (request === openSequenceRequestRef.current
        && latestProjectIdRef.current === projectId
        && latestDraftRef.current === priorDraft) {
        setMessage(error instanceof Error ? error.message : 'Could not reopen this recording.');
      }
    }
  }

  // One place where a draft actually reaches storage, so the name is
  // sanitized exactly once and every caller reports the same way.
  function persistDraft(recipe, describe) {
    try {
      const validTargets = validatePatternLabLayerTargets(recipe, {
        sectionTargets: project.sectionTargets,
        strips: project.strips,
        compiledWiring: project.compiledWiring,
      });
      if (!validTargets.valid) throw new TypeError(validTargets.message);
      const saved = savePatternLabDraft(normalizePatternLabRecipe({
        ...recipe,
        name: sanitizeDraftName(recipe.name, sourceRecipe?.name || 'Untitled design'),
      }));
      setDraft(saved);
      refreshDrafts();
      setMessage(describe(saved));
      setActiveWorkflowStep(3);
      return saved;
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save this private draft.');
      return null;
    }
  }

  // The primary save. For a design that has never been saved it writes a new
  // record. For one that HAS been saved it writes a SECOND record with a
  // fresh id — so the default action can never destroy the version the owner
  // already kept. Overwriting is still available, but only from the button
  // that says out loud which design it overwrites.
  function saveDraft() {
    if (!draft || sectionState?.supported === false || !layerTargetValidation.valid) {
      if (!layerTargetValidation.valid) setMessage(layerTargetValidation.message);
      if (sectionState?.message) setMessage(sectionState.message);
      return;
    }
    if (saveOptions?.canReplace) {
      const copy = createSavedCopy(draft, drafts);
      setUndoEntry(null);
      persistDraft(copy, saved => `Saved as a new design — ${saved.name}. ${saveOptions.savedName} is untouched.`);
      return;
    }
    const named = { ...draft, name: uniqueDraftName(sanitizeDraftName(draft.name, sourceRecipe?.name || 'Untitled design'), drafts, { exceptId: draft.id }) };
    setUndoEntry(null);
    persistDraft(named, saved => `Saved privately — ${saved.name}`);
  }

  function replaceSavedDraft() {
    if (!draft || !saveOptions?.canReplace || sectionState?.supported === false || !layerTargetValidation.valid) {
      if (!layerTargetValidation.valid) setMessage(layerTargetValidation.message);
      if (sectionState?.message) setMessage(sectionState.message);
      return;
    }
    const previousSaved = drafts.find(item => item.id === draft.id);
    const named = { ...draft, name: uniqueDraftName(sanitizeDraftName(draft.name, sourceRecipe?.name || 'Untitled design'), drafts, { exceptId: draft.id }) };
    const saved = persistDraft(named, next => `Replaced ${saveOptions.savedName} with ${next.name}.`);
    if (!saved || !previousSaved) return;
    offerUndo(`Replaced “${saveOptions.savedName}”.`, () => {
      savePatternLabDraft(previousSaved);
      setDraft(cloneRecipe(previousSaved));
      refreshDrafts();
      setMessage(`Put ${previousSaved.name} back the way it was.`);
      setUndoEntry(null);
    });
  }

  function keepCreativeLook() {
    if (!draft?.journey) return;
    const fallbackName = `${draft.journey.stops.slice(0, 2).map(stop => {
      const match = {
        '#f2a65a': 'Amber', '#6d4cc7': 'Violet', '#3478c9': 'Blue',
        '#d6a85f': 'Gold', '#2d766f': 'Forest', '#66b8b1': 'Sea',
      }[stop.color];
      return match || 'Color';
    }).join(' ')} drift`;
    const named = {
      ...draft,
      name: sanitizeDraftName(draft.name, fallbackName),
    };
    setUndoEntry(null);
    persistDraft(named, saved => creativeSavedVersion
      ? `Updated ${saved.name}. Saved in this browser.`
      : `Kept ${saved.name}. Saved in this browser.`);
  }

  function saveCreativeCopy() {
    if (!draft?.journey) return;
    const copy = createSavedCopy(draft, drafts);
    setUndoEntry(null);
    persistDraft(copy, saved => `Kept ${saved.name} as a new look.`);
  }

  // Deleting is destructive, so it needs a way back. It gets an undo rather
  // than a confirm dialog: a confirm taxes every delete, including the many
  // that are correct, and still gives nothing back to an owner who taps
  // "Delete" by accident and then confirms by reflex. The undo costs nothing
  // when the delete was intended and restores the draft to its exact place
  // in the list when it was not.
  function deleteDraft(saved, index) {
    try {
      if (!deletePatternLabDraft(saved.id)) return;
      refreshDrafts();
      setMessage(`Deleted ${saved.name}.`);
      offerUndo(`Deleted “${sanitizeDraftName(saved.name)}”.`, () => {
        writePatternLabDrafts(restoreDraftAtIndex(readPatternLabDrafts(), saved, index));
        // Restoring writes the whole list back, so nothing else in it moves.
        refreshDrafts();
        setMessage(`Put ${sanitizeDraftName(saved.name)} back.`);
        setUndoEntry(null);
      });
      void remaining;
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not delete this private draft.');
    }
  }

  async function exportRecipe() {
    if (!draft || sectionState?.supported === false) {
      if (sectionState?.message) setMessage(sectionState.message);
      return;
    }
    try {
      const canonical = normalizePatternLabRecipe(draft);
      const exported = await downloadJsonFile(safeFilename(canonical.name), canonical, { preferPicker: false });
      setMessage(exported ? `Exported ${canonical.name}` : 'Export was canceled. Nothing was downloaded.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not export this recipe.');
    }
  }

  async function bakeForCard(_compatibility, { signal } = {}) {
    if (!draft) throw new TypeError('Choose a Pattern Lab recipe before baking.');
    if (sectionState?.supported === false) throw new TypeError(sectionState.message);
    if (!layerTargetValidation.valid) throw new TypeError(layerTargetValidation.message);
    if (sectionState?.scoped) throw new TypeError('Section designs use the existing Patterns preview route and cannot be baked from Lab yet.');
    return bakePatternLabRecipe({
      recipe: draft,
      strips: project.strips,
      groups: project.layoutLayerGroups,
      symmetry: project.layoutSymmetry,
      sidesMirrored: project.sidesMirrored,
      wiring: project.wiring,
      compiledWiring: project.compiledWiring,
      sectionTargets: project.sectionTargets,
      hidden: project.hidden,
      audioLanes: draft.offlineAudio,
      render: {
        bpm: project.bpm,
        gammaEnabled: project.gammaEnabled,
        gammaValue: project.gammaValue,
        symSettings: project.symSettings,
      },
      signal,
    });
  }

  async function useInProject({ bakeResult = null, navigateAfter = false, projectLibraryOnly = false, saveAsNew = false } = {}) {
    if (!draft || !compatibility) {
      return { ok: false, message: 'Choose and validate a Pattern Lab recipe first.' };
    }
    if (sectionState?.supported === false) return { ok: false, message: sectionState.message };
    if (!layerTargetValidation.valid) return { ok: false, message: layerTargetValidation.message };
    if (sectionState?.scoped && compatibility.classification !== 'live-on-card' && !projectLibraryOnly) {
      return { ok: false, message: 'This section design cannot be flattened or baked safely. Return to a simple pattern or edit the whole piece.' };
    }
    const result = await createPatternLabHandoff({
      recipe: draft,
      compatibility,
      bakeResult,
      saveAsNew,
      projectLibraryOnly,
      controller: project.standaloneController,
      strips: project.strips,
      groups: project.layoutLayerGroups,
      symmetry: project.layoutSymmetry,
      sidesMirrored: project.sidesMirrored,
      wiring: project.wiring,
      compiledWiring: project.compiledWiring,
      sectionTargets: project.sectionTargets,
      hidden: project.hidden,
      symSettings: project.symSettings,
      render: {
        bpm: project.bpm,
        gammaEnabled: project.gammaEnabled,
        gammaValue: project.gammaValue,
        symSettings: project.symSettings,
      },
    });
    if (result.kind === 'blocked') {
      return {
        ok: false,
        message: result.reasons?.[0]?.message || 'This pattern is not ready to add to the project.',
      };
    }
    const nextController = await applyPatternLabHandoff(project.standaloneController, result);
    if (nextController === project.standaloneController) {
      return { ok: false, message: 'The project rejected this addition. Nothing was changed.' };
    }
    const applied = project.setStandaloneController(nextController);
    if (applied?.ok !== true) {
      const firstError = applied?.errors?.[0];
      return {
        ok: false,
        message: (typeof firstError === 'string' ? firstError : firstError?.message)
          || 'The project could not accept this addition. Nothing was changed.',
      };
    }
    if (result.kind === 'look' && result.look.patternLabRecipe?.base?.kind !== 'color-journey') {
      project.setPatchBoard(current => applySavedLookToPatchBoard({
        patchBoard: current,
        strips: project.strips,
        savedLook: result.look,
      }));
    }
    if (result.kind === 'sequence') {
      const downloaded = await downloadJsonFile(
        `${result.asset.id}.lightweaver-controller.json`,
        result.package,
        { preferPicker: false },
      );
      return {
        ok: true,
        message: downloaded
          ? `${result.replaceSequenceAssetId ? 'Updated' : 'Added'} ${result.asset.label} as a recording and downloaded its verified controller package.`
          : `${result.replaceSequenceAssetId ? 'Updated' : 'Added'} ${result.asset.label} as a recording. Its verified media is saved with this project for card installation.`,
      };
    }
    const successMessage = result.kind === 'project-look'
      ? `Added ${result.look.label} to Patterns. Studio only — card setup was not changed.`
      : `Added and selected ${result.look.label} in the project.`;
    return new Promise(resolve => {
      setPendingProjectSave({ message: successMessage, navigateAfter, resolve });
    });
  }

  async function recordFlowInProject({ scene, bakeResult, sourceSnapshot }) {
    const current = projectRef.current;
    const projectId = current.projectId;
    const fresh = {
      ...sourceSnapshot,
      scene,
      strips: current.strips,
      patchBoard: current.patchBoard,
      wiring: current.wiring,
      compiledWiring: current.compiledWiring,
      sectionFamilies: current.sectionFamilies,
      layoutLayerGroups: current.layoutLayerGroups,
      symmetry: current.layoutSymmetry,
      sidesMirrored: current.sidesMirrored,
      palette: current.palette,
      hidden: current.hidden,
    };
    const verified = await verifySceneExpressionFlowBake(bakeResult, fresh);
    if (!verified.ok) throw new Error(`The Flow recording no longer matches this project (${verified.reason}). Record it again.`);
    const result = await createRecordedSequenceAsset({
      kind: 'expression-scene', bakeResult, controller: current.standaloneController,
      label: scene.name, sourceSnapshot,
    });
    if (projectRef.current.projectId !== projectId || projectRef.current.standaloneController !== current.standaloneController) {
      throw new Error('The project changed while this Flow recording was being saved. Record it again.');
    }
    const nextController = await applyRecordedSequenceAsset(current.standaloneController, result);
    if (projectRef.current.projectId !== projectId || projectRef.current.standaloneController !== current.standaloneController) {
      throw new Error('The project changed while this Flow recording was being saved. Record it again.');
    }
    const applied = current.setStandaloneController(nextController);
    if (applied?.ok !== true) {
      const first = applied?.errors?.[0];
      throw new Error((typeof first === 'string' ? first : first?.message) || 'The project could not save this Flow recording.');
    }
    return new Promise(resolve => {
      setPendingProjectSave({
        message: `Recorded ${result.asset.label} in the project with its editable Flow source.`,
        navigateAfter: false, resolve,
      });
    });
  }

  // The primary action always returns the design to Patterns. Card-ineligible
  // recipes are stored there as project-only linked designs; the diagnostics
  // below retain the separate bake/simplify paths that can later make one safe
  // to install.
  async function useInProjectPrimary() {
    if (!draft || !compatibility || projectActionBusy) return;
    setProjectActionBusy(true);
    setMessage('Adding to project…');
    try {
      const result = await useInProject({
        navigateAfter: true,
        projectLibraryOnly: compatibility.classification !== 'live-on-card',
      });
      if (result.ok === true) return;
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not add this pattern to the project.');
    } finally {
      setProjectActionBusy(false);
    }
  }

  async function importRecipe(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        setImportErrors([`file: must be smaller than ${Math.round(MAX_IMPORT_BYTES / 1024)} KB`]);
        setMessage('');
        return;
      }
      const temporary = JSON.parse(await file.text());
      const validationErrors = validateImportDocument(temporary);
      if (validationErrors.length) {
        setImportErrors(validationErrors);
        setMessage('');
        return;
      }
      const normalized = normalizePatternLabRecipe(temporary);
      const source = sourceFromRecipe(normalized);
      setSourceRecipe(source);
      setDraft(cloneRecipe(normalized));
      setPreviewTime(0);
      setImportErrors([]);
      setMessage(`Imported ${normalized.name}. Save when you want to keep it privately.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The file is not a valid Pattern Lab recipe.';
      setImportErrors([detail].slice(0, 4));
      setMessage('');
    }
  }

  if (sceneEditorOpen) return (
    <SceneExpressionEditor
      project={project}
      onSaveProject={onSaveProject}
      onInstallScene={onInstallExpressionScene}
      onRecordFlow={recordFlowInProject}
      installationReceipt={expressionInstallationReceipt}
      onStartPhysicalPreview={onStartExpressionScenePreview}
      physicalPreviewContextKey={expressionPreviewContextKey}
      onClose={() => setSceneEditorOpen(false)}
    />
  );

  return (
    <main
      className="screen plab-screen"
      data-testid="pattern-lab-screen"
      data-sheet-detent={mobileDrawer ? sheetDetent : "desktop"}
      ref={screenRef}
    >
      <div className="plab-scroll">
        <header className="plab-toolbar" data-testid="pattern-lab-toolbar" inert={sheetModal ? '' : undefined}>
          <div className="plab-toolbar-identity">
            <svg className="plab-toolbar-mark" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 3h6M10 3v5l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3"/>
              <path d="M7.8 15h8.4"/>
            </svg>
            {/* The board leads with a kicker and a sentence saying what this
                screen is: a private workspace that changes nothing until you
                send a look back. Without it the Lab opened on a bare title and
                never said the one thing that makes it safe to experiment in. */}
            <span className="plab-kicker">Studio · Patterns · Lab</span>
            <h1>Pattern Lab</h1>
            <span
              className="plab-private-status"
              role="status"
              aria-label="Private workspace. Live preview controls the lights only when enabled."
              title="Private workspace: Live preview controls the lights only when enabled"
              data-tooltip="Private workspace: Live preview controls the lights only when enabled"
              data-tooltip-align="start"
            >
              <span aria-hidden="true" />
            </span>
          </div>
          {/* The board's masthead says what this screen is before it says what
              you can do in it — "your project stays exactly as it is" is the
              sentence that makes the Lab safe to experiment in, and it was
              nowhere on the shipped screen. The way back out belongs here too;
              the Lab is entered from Patterns and had no marked exit. */}
          <button
            type="button"
            className="plab-back"
            data-testid="pattern-lab-back"
            onClick={() => { window.location.hash = '#screen=pattern'; }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
            Back to Patterns
          </button>
          <button
            type="button"
            className="plab-build-scene"
            data-testid="pattern-lab-build-scene"
            onClick={() => setSceneEditorOpen(true)}
          >
            Build scene
          </button>
          <nav className="plab-workflow" aria-label="Pattern Lab workflow">
            {WORKFLOW.map(([title, description, tooltip, icon], index) => (
              <button
                key={title}
                type="button"
                className="plab-workflow-step"
                aria-label={title}
                aria-current={activeWorkflowStep === index ? 'step' : undefined}
                title={`${title}: ${description}`}
                data-tooltip={tooltip}
                data-tooltip-align={index > 0 ? 'end' : undefined}
                onClick={() => openWorkflowStep(index)}
              >
                <span className="plab-step-icon" aria-hidden="true">{icon}</span>
                <span className="plab-workflow-label">{title}</span>
              </button>
            ))}
          </nav>
        </header>

        {/* The card verdict, pinned under the masthead as the board has it.
            It used to live inside the "Card compatibility & diagnostics" fold
            at the bottom of the inspector, which meant you could sculpt for
            twenty minutes before finding out the piece cannot play it. The
            copy is the same map the promoted button reads, so the two cannot
            drift. */}
        {draft && compatibility && (
          <div
            className="plab-verdict"
            data-classification={compatibility.classification}
            data-testid="pattern-lab-verdict"
          >
            <span className="plab-verdict-tag">
              {draft.base?.kind === 'color-journey'
                ? (compatibility.classification === 'live-on-card' ? 'Standalone ready' : 'Studio only')
                : (COMPATIBILITY_OUTCOMES.find(([id]) => id === compatibility.classification) || [null, 'Checking'])[1]}
            </span>
            <p>{draft.base?.kind === 'color-journey'
              ? compatibilityBadge(compatibility, draft)
              : compatibilityBadge(compatibility, draft)}</p>
          </div>
        )}

        <section className="plab-workspace" aria-label="Pattern authoring workspace" ref={workspaceRef}>
          <div className="plab-preview" inert={sheetModal ? '' : undefined}>
            <div className="plab-preview-bar" data-working={pendingPatternId ? 'true' : undefined}>
              {/* The design's name lives ON the design, in the bar directly
                  above the artwork, and is editable at any moment. It is
                  deliberately NOT a prompt attached to the save button:
                  naming is how you recognise the thing you made, so it
                  belongs with the thing, not behind a dialog that appears
                  once and then never again. Being here it is also visible at
                  every sheet detent on a phone, so an owner can rename while
                  watching the piece run. */}
              {previewRecipe ? (
                <input
                  className="plab-draft-name"
                  data-testid="pattern-lab-draft-name"
                  type="text"
                  aria-label="Design name"
                  placeholder="Name this design"
                  maxLength={MAX_DRAFT_NAME_LENGTH}
                  value={previewRecipe.name}
                  onChange={event => renameDraft(event.target.value)}
                  onBlur={settleDraftName}
                  onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                />
              ) : <span>Artwork preview</span>}
              <div className="plab-preview-meta">
                {/* The tile the owner tapped carries its own working state, but on a
                    phone the controls sheet settles onto Sculpt the moment a pattern
                    is chosen and takes that tile off screen. This bar is the one line
                    visible at EVERY sheet detent, so the acknowledgement is said here
                    too — where he is already looking, right above the artwork. */}
                <span
                  className={`plab-preview-status${pendingPatternId ? ' is-working' : ''}`}
                  data-testid="pattern-lab-preview-status"
                  data-working={pendingPatternId ? 'true' : undefined}
                  role="status"
                  aria-live="polite"
                >
                  {pendingPatternId && <span className="plab-tile-working-dot" aria-hidden="true" />}
                  <span className="plab-preview-status-label">
                    {pendingPatternId
                      ? 'Preparing this pattern…'
                      : (previewRecipe ? 'Mapped to current artwork' : 'No source selected')}
                  </span>
                </span>
                <button
                  type="button"
                  className="plab-listen"
                  data-testid="pattern-lab-listen"
                  aria-pressed={liveAudio.listening}
                  title="Let the preview hear the room through this computer's microphone"
                  onClick={liveAudio.toggle}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>
                  <span className="plab-listen-label">{liveAudio.listening ? 'Listening' : 'Listen'}</span>
                </button>
                <button
                  type="button"
                  className="plab-play"
                  disabled={!previewRecipe}
                  aria-pressed={playing}
                  onClick={() => {
                    if (auditionStopId) {
                      setAuditionStopId(null);
                      setPlaying(true);
                    } else {
                      setPlaying(value => !value);
                    }
                  }}
                >{auditionStopId ? 'Resume journey' : playing ? 'Pause' : 'Play'}</button>
                <button
                  ref={drawerTriggerRef}
                  type="button"
                  className="plab-drawer-trigger"
                  aria-label="Pattern controls"
                  aria-expanded={drawerOpen}
                  aria-controls="plab-controls-drawer"
                  onClick={toggleDrawer}
                >Controls</button>
              </div>
            </div>
            {liveAudio.error && (
              <p className="plab-listen-note" data-testid="pattern-lab-listen-note" role="status">{liveAudio.error}</p>
            )}
            <div className="plab-stage" ref={previewStageRef}>
              {previewRecipe ? (
                <div
                  className={`plab-preview-content${instrumentResponse.patternSequence > 0 ? ' is-pattern-transition' : ''}`}
                  data-testid="pattern-lab-preview-content"
                  data-pattern-transition={instrumentResponse.patternSequence > 0 ? 'true' : 'false'}
                >
                  <PatternLabPreview
                    recipe={previewRecipe}
                    previewTime={previewTime}
                    playing={playing}
                    geometry={geometry}
                    displayGeometry={shownGeometry}
                    livePreviewEnabled={livePreviewEnabled && active}
                    onLivePreviewChange={setLivePreviewEnabled}
                    fallbackLook={project.standaloneController?.defaultLook}
                    onRenderStatus={handlePreviewRenderStatus}
                    selectedStripIds={selectedStripIds}
                    onStripSelect={selectArtworkStrip}
                  />
                </div>
              ) : (
                <>
                  <SculpturePlaceholder />
                  <div className="plab-empty">
                    <span className="plab-empty-rule" aria-hidden="true" />
                    <h2>{previewBaseSupport.supported ? 'Begin with a pattern' : 'Layer preview unavailable'}</h2>
                    <p>{previewBaseSupport.supported
                      ? 'Choose a built-in look in the inspector. Pattern Lab makes a private copy you can stretch into a longer, less repetitive experience.'
                      : previewBaseSupport.message}</p>
                    <button type="button" className="btn primary" onClick={() => {
                      setActiveWorkflowStep(0);
                      if (mobileDrawer) setSheetDetent('full');
                      requestAnimationFrame(() => requestAnimationFrame(() => {
                        openPatternPicker(document.getElementById('plab-base-pattern'));
                      }));
                    }}>Choose pattern</button>
                  </div>
                </>
              )}
              {instrumentResponse.sequence > 0 && (
                <span
                  key={instrumentResponse.sequence}
                  className="plab-preview-response"
                  data-testid="pattern-lab-preview-response"
                  data-response-kind={instrumentResponse.kind}
                  data-response-sequence={instrumentResponse.sequence}
                  aria-hidden="true"
                />
              )}
            </div>

            {/* The board's view row, under the artwork. Two entries, not five:
                Piece and Strip are two arrangements of the frame the renderer
                already makes. Grid, Coordinates and "Why is this dark?" are on
                the board too and are deliberately NOT here — nothing in the
                app answers them yet, and five buttons where two work is worse
                than two. */}
            {draft && (
              <div className="plab-view-controls">
                <label className="plab-edit-area">
                  <span>Edit area</span>
                  <select
                    aria-label="Edit area"
                    aria-invalid={sectionState?.resolved === false ? 'true' : undefined}
                    value={sectionState?.selectedTargetId || PATTERN_LAB_WHOLE_PIECE_ID}
                    onChange={event => selectEditArea(event.target.value)}
                  >
                    {sectionState?.resolved === false && (
                      <option value={sectionState.selectedTargetId} disabled>{sectionState.selectedTargetId} · unavailable</option>
                    )}
                    {editAreas.map(area => <option key={area.id} value={area.id}>{area.label}</option>)}
                  </select>
                </label>
                {!previewFailed && (
                  <div className="plab-views" role="group" aria-label="Preview view" data-testid="pattern-lab-views">
                    <button
                      type="button"
                      className={previewView === 'piece' ? 'on' : undefined}
                      aria-pressed={previewView === 'piece'}
                      onClick={() => setPreviewView('piece')}
                      title="The lights where they physically sit"
                    >Piece</button>
                    <button
                      type="button"
                      className={previewView === 'strip' ? 'on' : undefined}
                      aria-pressed={previewView === 'strip'}
                      onClick={() => setPreviewView('strip')}
                      title="The same lights in the order the card addresses them"
                    >Strip</button>
                  </div>
                )}
                {(sectionState?.message || targetWarning) && (
                  <p className="plab-target-warning" data-testid="pattern-lab-target-warning" role="alert">{sectionState?.message || targetWarning}</p>
                )}
              </div>
            )}
          </div>

          {/* The journey appears under the artwork only while Evolve is the
              open step. It is the one control in the Lab that genuinely needs
              width, and a permanent strip would have cost the artwork a third
              of its height for the three quarters of the time you are not
              building a journey. On a phone the sheet already owns the bottom
              of the screen, so there is nowhere for this to go and Evolve
              keeps its own scrub. */}
          {!mobileDrawer && openInspectorStep === 2 && draft && (
            <PatternLabJourney
              recipe={draft}
              previewTime={previewTime}
              onPreviewTime={changePreviewTime}
            />
          )}

          {sheetModal && (
            <button className="plab-drawer-backdrop" type="button" aria-label="Dismiss pattern controls" onClick={closeDrawer} />
          )}
          <aside
            ref={drawerRef}
            id="plab-controls-drawer"
            className={`plab-controls${drawerOpen ? ' drawer-open' : ''}`}
            aria-label="Pattern Lab controls"
            data-detent={mobileDrawer ? sheetDetent : undefined}
            role={mobileDrawer ? 'dialog' : undefined}
            aria-modal={mobileDrawer && drawerOpen ? (sheetModal ? 'true' : 'false') : undefined}
            aria-hidden={mobileDrawer && !drawerOpen ? 'true' : undefined}
            inert={mobileDrawer && !drawerOpen ? '' : undefined}
            onFocusCapture={activateInspectorStep}
            onPointerDownCapture={activateInspectorStep}
            onKeyDown={trapDrawerFocus}
          >
            {mobileDrawer && (
              <button
                type="button"
                className="plab-sheet-handle"
                aria-label="Adjust the controls sheet height"
                title={`Controls sheet: ${sheetDetent}. Drag or tap to resize.`}
                data-testid="pattern-lab-sheet-handle"
                onPointerDown={beginSheetDrag}
                onClick={cycleSheetDetent}
              ><span aria-hidden="true" /></button>
            )}
            <div className="plab-control-heading">
              <span>Pattern inspector</span>
              <span>{draft ? 'Private draft' : 'Choose below'}</span>
              <button
                ref={drawerCloseRef}
                type="button"
                className="plab-drawer-close"
                aria-label="Close pattern controls"
                onClick={closeDrawer}
              >Close</button>
            </div>
            {/* On a phone the sheet is a flex column: handle, heading, this
                scroller, then the action bar as a sibling rather than an
                overlay — so the save row can no longer sit on top of the last
                section. `display: contents` above the breakpoint keeps the
                desktop two-pane column byte-identical to what it was. */}
            <div className="plab-sheet-scroll" ref={sheetScrollRef}>
            <div id="plab-pattern-select">
              <PatternLabControls
                patterns={patterns}
                recipe={draft}
                selectedPatternId={PATTERN_LAB_GENERATOR_IDS.includes(draft?.base?.kind)
                  ? `generator:${draft.base.kind}`
                  : draft?.base?.patternId || ''}
                onPatternChange={choosePattern}
                pendingPatternId={pendingPatternId}
                onMacroChange={changeMacro}
                onPlaybackChange={changePlayback}
                onPieceColorChange={changePieceColor}
                pieceColorHue={draft ? paletteBaseHue(draft.palette) : 30}
                onAdvancedChange={changeAdvanced}
                onParamChange={changeParam}
                activeWorkflowStep={openInspectorStep}
                instrumentResponse={instrumentResponse}
                onOpenStep={openWorkflowStep}
              />
              {draft && <PatternLabLayers
                recipe={draft}
                patterns={patterns}
                areas={editAreas}
                scoped={sectionState?.scoped}
                baseScope={sectionState?.scoped ? sectionState?.area?.label || `${sectionState?.selectedTargetId} (missing)` : 'Whole piece'}
                targetValidation={layerTargetValidation}
                onAdd={addLayer}
                onChange={updateLayer}
                onRemove={removeLayer}
                onMove={moveLayer}
              />}
            </div>
            {(draft?.base?.kind === 'color-journey' || openInspectorStep === 0) && <ColorJourneyComposer
              recipe={draft}
              variations={creativeVariations}
              savedLooks={drafts.filter(saved => saved.journey)}
              saveState={creativeSaveState}
              rehearsal={rehearsal}
              canUndo={Boolean(undoEntry)}
              onStart={startSlowColorDrift}
              onRecipeChange={changeCreativeRecipe}
              onTryVariation={tryCreativeVariation}
              onSelectVariation={selectCreativeVariation}
              onOpenSaved={openDraft}
              onUndo={runUndo}
              onRehearsalChange={setRehearsal}
              auditionStopId={auditionStopId}
              onPreviewColor={stopId => holdColorStop(draft, stopId)}
            />}
            {workingCopyError && <p className="plab-working-copy-error" role="alert">{workingCopyError}</p>}
            <PatternLabEvolution
              recipe={draft}
              previewTime={previewTime}
              onEvolutionChange={changeEvolution}
              onPreviewTime={changePreviewTime}
              onAudioAnalysis={changeAudioAnalysis}
              activeWorkflowStep={openInspectorStep}
              instrumentResponse={instrumentResponse}
              onOpenStep={openWorkflowStep}
            />


            {draft && (
              <details
                ref={runtimeToolsRef}
                className="plab-runtime-tools"
                data-testid="pattern-lab-runtime-tools"
                data-source-recipe-id={sourceRecipe?.id}
                data-draft-recipe-id={draft.id}
                data-preview-time={previewTime}
                data-source-recipe-snapshot={JSON.stringify(sourceRecipe)}
              >
                <summary>Card compatibility &amp; diagnostics</summary>
                <div className="plab-runtime-tools-body">
                  <ul className="plab-compatibility-outcomes" aria-label="Card compatibility outcomes">
                    {COMPATIBILITY_OUTCOMES.map(([classification, label]) => (
                      <li
                        key={classification}
                        aria-current={compatibility?.classification === classification ? 'true' : undefined}
                      >{label}</li>
                    ))}
                  </ul>
                  <PatternLabExport
                    compatibility={compatibility}
                    recipe={draft}
                    onBake={bakeForCard}
                    onUseInProject={useInProject}
                    onOpenSequenceAsset={openSequenceAsset}
                    onSimplify={simplifyForCard}
                    onRemoveFeature={removeUnsupportedFeatures}
                    authoringDisabled={sectionState?.supported === false || !layerTargetValidation.valid || !previewBaseSupport.supported}
                    authoringDisabledMessage={sectionState?.message || layerTargetValidation.message || previewBaseSupport.message}
                  />
                  {compatibility?.simplification?.variant
                    && compatibility.simplification.resolvesCompatibility !== true && (
                    <div className="plab-runtime-cleanup">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => useDraftVariant(compatibility.simplification.variant, 'Created')}
                      >Create cleanup variant</button>
                      <small>This keeps the source intact, but the new draft remains Studio only until every unknown is measured.</small>
                    </div>
                  )}
                  <PatternLabDiagnostics
                    diagnostics={diagnostics}
                    onPause={pauseDiagnostics}
                    onFrameStep={stepDiagnosticsFrame}
                  />
                </div>
              </details>
            )}

            {workspaceAssets.conflict && (
              <div className="plab-import-errors" role="alert">
                <strong>Workspace patterns changed on another device.</strong>
                <p>Keep the online version and preserve this device&apos;s colliding work as named local copies.</p>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => resolveWorkspaceAssetConflict('keep-both')}
                >Keep both copies</button>
              </div>
            )}


            <section className="plab-private-library" aria-labelledby="plab-private-heading">
              <div className="plab-library-heading">
                <div><span className="plab-section-index">Saved</span><h2 id="plab-private-heading">Private drafts</h2></div>
                <span>{drafts.length}</span>
              </div>
              {draftState === 'loading' && <p>Loading private drafts…</p>}
              {draftState === 'unavailable' && <p role="alert">Private draft storage is unavailable in this browser.</p>}
              {draftState === 'unrecoverable' && <p role="alert">Private drafts could not be recovered. Existing data was left untouched.</p>}
              {draftState === 'ready' && drafts.length === 0 && <p>No saved drafts yet. Your first save will be kept in your private workspace.</p>}
              {drafts.length > 0 && (
                <ul>
                  {drafts.map((saved, index) => (
                    <li key={saved.id} className="plab-draft-row">
                      <button type="button" onClick={() => openDraft(saved)} aria-label={`Open ${saved.name}`}>
                        <strong>{saved.name}{draft?.id === saved.id ? <span className="plab-draft-open-flag"> · open</span> : null}</strong>
                        <small>{Math.round(saved.evolution.durationSeconds / 60)} min · {saved.evolution.character.replaceAll('-', ' ')}</small>
                      </button>
                      <button
                        type="button"
                        className="plab-draft-delete"
                        data-testid="pattern-lab-draft-delete"
                        aria-label={`Delete ${saved.name}`}
                        title={`Delete ${saved.name}`}
                        onClick={() => deleteDraft(saved, index)}
                      >
                        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                          <path d="M5 7h14M10 7V5h4v2M8 7l1 12h6l1-12" />
                        </svg>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {importErrors.length > 0 && (
              <div className="plab-import-errors" role="alert">
                <strong>Could not import recipe</strong>
                <ul>{importErrors.map((error, index) => <li key={`${error}-${index}`}>{error}</li>)}</ul>
              </div>
            )}
            </div>

            {/* The sheet's pinned foot. The undo bar sits here rather than
                floating over the artwork because this strip is the one part
                of the sheet that is visible at EVERY detent — peek, half and
                full — so an undo is never something the owner has to go and
                find. */}
            <div className="plab-sheet-footer" data-testid="pattern-lab-primary-actions">
              {message && <p className="plab-save-status" data-testid="pattern-lab-save-status" aria-live="polite">{message}</p>}
              {undoEntry && (
                <div className="plab-undo-bar" data-testid="pattern-lab-undo-bar" role="status">
                  <span>{undoEntry.label}</span>
                  <button type="button" className="btn" data-testid="pattern-lab-undo" onClick={runUndo}>Undo</button>
                  <button
                    type="button"
                    className="plab-undo-dismiss"
                    aria-label="Dismiss undo"
                    onClick={() => setUndoEntry(null)}
                  >×</button>
                </div>
              )}
              {draft && compatibility && (
                <div className="plab-use-in-project-promoted" data-testid="pattern-lab-use-in-project-promoted">
                  <button
                    id="plab-add-to-patterns"
                    type="button"
                    className="btn primary"
                    disabled={projectActionBusy || sectionState?.supported === false || !layerTargetValidation.valid}
                    aria-busy={projectActionBusy ? 'true' : undefined}
                    onClick={() => void useInProjectPrimary()}
                  >{projectActionBusy ? 'Adding…' : promotedActionLabel(compatibility, handoffIdentity?.updating)}</button>
                  <span
                    className="plab-compat-badge"
                    data-testid="pattern-lab-compat-badge"
                    data-classification={compatibility.classification}
                  >{compatibilityBadge(compatibility, draft)}</span>
                  <details className="plab-footer-help">
                    <summary>What happens?</summary>
                    <p>{promotedActionHint(compatibility, draft)}</p>
                  </details>
                </div>
              )}
              {draft && <div className="plab-actions">
                <button
                  id="plab-save-private"
                  type="button"
                  className="btn"
                  disabled={!draft || sectionState?.supported === false || !layerTargetValidation.valid}
                  onClick={draft.base?.kind === 'color-journey' ? keepCreativeLook : saveDraft}
                >{draft.base?.kind === 'color-journey' && creativeSavedVersion
                    ? 'Update private draft'
                    : saveOptions?.canReplace ? 'Save new private draft' : 'Save private draft'}</button>
                {(draft.base?.kind === 'color-journey' ? Boolean(creativeSavedVersion) : saveOptions?.canReplace) && (
                  <button
                    type="button"
                    className="btn"
                    data-testid="pattern-lab-replace-draft"
                    disabled={sectionState?.supported === false || !layerTargetValidation.valid}
                    onClick={draft.base?.kind === 'color-journey' ? saveCreativeCopy : replaceSavedDraft}
                  >{draft.base?.kind === 'color-journey' ? 'Save new private draft' : saveOptions.replaceLabel}</button>
                )}
                {/* File in/out is library housekeeping, not playing. It is
                    hidden at the peek and half detents (CSS) so the play
                    strip's action row stays one line of two full-size save
                    buttons instead of wrapping to two rows of clipped
                    labels, which is what it did the moment Replace joined
                    it. Both are back at full height, where the drafts list
                    and the browser live. */}
                <details className="plab-recipe-files">
                  <summary>Recipe files</summary>
                  <div>
                    <button type="button" className="btn plab-action-file" disabled={!draft || sectionState?.supported === false} onClick={exportRecipe}>Export recipe</button>
                    <button type="button" className="btn plab-action-file" onClick={() => importRef.current?.click()}>Import recipe</button>
                    <input ref={importRef} className="plab-file-input" aria-label="Import recipe" aria-hidden="true" tabIndex={-1} type="file" accept=".lwrecipe.json,application/json" onChange={importRecipe} />
                  </div>
                </details>
              </div>}
            </div>
          </aside>
        </section>
      </div>
    </main>
  );
}
