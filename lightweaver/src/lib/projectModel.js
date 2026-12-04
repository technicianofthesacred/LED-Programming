import { PALETTE_DEFAULT } from '../data.js';
import { NO_POWER_LIMIT_MILLIAMPS } from './powerRecommendation.js';
import { normalizeMotionSmoothing } from './motionSmoothing.js';
import {
  DEFAULT_WLED_PHYSICAL_CONTROLS,
  normalizeWledPhysicalControls,
} from './wledControlContract.js';
import {
  DEFAULT_STANDALONE_CONTROLS,
  DEFAULT_STANDALONE_LED,
  DEFAULT_STANDALONE_RUNTIME_MODE,
  DEFAULT_STANDALONE_OUTPUTS,
  STANDALONE_RUNTIME_MODES,
} from './standaloneController.js';
import { CARD_HARDWARE_CONTRACT, normalizeCardLedType } from './cardHardwareContract.js';
import { defaultPortRoles, normalizePortRoles } from './portRoles.js';
import { normalizeCardVisualLook } from './cardVisualLook.js';
import { normalizePatternLabSequenceAssets } from './patternLabHandoff.js';
import { normalizeSavedLooks, sectionLookKey } from './sectionLookModel.js';
import {
  createDefaultPatchBoard,
  DEFAULT_DATA_WIRE_COUNT,
  migrateChainToStripOrder,
  normalizePatchBoard,
} from './patchBoard.js';
import { createDefaultCircleLayout, isDefaultCircleLayout } from './defaultCircleLayout.js';
import { makeDefaultWiring, migrateWiring, normalizeWiring } from './wiringModel.js';
import { isClosedPathData } from './pathClosure.js';
import { groupingsForProject, remapGroupingsStripIds } from './groupings.js';
import {
  deriveLegacyPatternCycleIds,
  derivePlaylistLookIds,
  isDefaultPatternCycle,
  isImplicitDefaultPatternPlaylist,
  normalizeCardPlaylist,
} from './cardPlaylist.js';
import { normalizeKaleidoscope } from './kaleidoscope.js';
import { createEmptyExpressionScenes, normalizeExpressionScenesForProject } from './sceneExpressionProject.js';
import { remapMirrorSetStripIds } from './mirrorSets.js';
import { migrateMirrorSetsToSymmetry, normalizeSymmetry, remapSymmetryStripIds } from './pieceSymmetry.js';

export const PROJECT_VERSION = 3;
const FOREIGN_PROJECT_FORMATS = new Set([
  'lightweaver.library-backup',
  'lightweaver.mapper-project',
]);

// Defect C1b: the provenance marker `reconstructInstalledCardState` (in
// cardProjectAdoption.js) writes onto a project rebuilt from a card's own
// /api/status readback — `{ kind: 'card-partial', cardId, at }`. Kept to a
// tight, defensively-normalized shape (never trusted verbatim from saved
// JSON) so a hand-edited or corrupt save can't smuggle an unexpected shape
// past `projectCopyLabel.js`'s `projectCopyKind`, the one place it is read.
// `null` means "no provenance to report" — the ordinary case for every
// project that was drawn, imported, or opened from a real save.
function normalizeProjectOrigin(value) {
  if (!value || typeof value !== 'object') return null;
  const kind = String(value.kind || '').trim();
  if (!kind) return null;
  return {
    kind,
    cardId: String(value.cardId || '').trim(),
    at: Number.isFinite(Number(value.at)) ? Number(value.at) : 0,
    // A card-copy names the card project it was copied from, and whether the
    // copy holds only strips and wiring (see cardCopyOrigin).
    ...(kind === 'card-copy' ? {
      sourceProjectId: String(value.sourceProjectId || '').trim(),
      partial: value.partial === true,
    } : {}),
  };
}

// The card this project was last saved to, carried in the project itself so a
// signed-in library knows which card plays it on any browser. It is NOT part
// of what the card plays: cardProjectFingerprint never reads it.
export function normalizeCardBinding(value) {
  if (!value || typeof value !== 'object') return null;
  const cardId = String(value.cardId || '').trim();
  if (!/^lw-[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(cardId)) return null;
  const revision = Number(value.projectRevision);
  return {
    cardId,
    projectRevision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    at: Number.isFinite(Number(value.at)) ? Number(value.at) : 0,
  };
}

function withCardBinding(project) {
  if (!project || typeof project !== 'object') return project;
  const binding = normalizeCardBinding(project?.cardBinding);
  if (binding) project.cardBinding = binding;
  else delete project.cardBinding;
  return project;
}

export function createProjectId() {
  const random = Math.random().toString(36).slice(2, 10);
  return `lwproj-${Date.now().toString(36)}-${random}`;
}

// A project WITHOUT symmetry must save exactly the shape it saved before
// symmetry existed. Its canonical hash is identity: an expression-scene install
// records the project's content hash on the card and in the installation
// record, so a new key (`symmetry: null`, `sidesMirrored: true`) or a dropped
// one (`mirrorSets: []`) would make every such card read as out of date. So the
// retired v1 `mirrorSets` stays as an always-empty tombstone in its old slot,
// and the symmetry fields are written only when they carry a choice.
export function symmetryLayoutFields(symmetry = null, symmetryOfferDismissed = false) {
  return {
    mirrorSets: [],
    ...(symmetry ? { symmetry } : {}),
    ...(symmetryOfferDismissed === true ? { symmetryOfferDismissed: true } : {}),
  };
}

// Layer groupings (lib/groupings.js) follow the same rule: `layout.groupings`
// is written only when the record carries a choice (a layer or a strip look),
// so a project that never used layers saves, and hashes, exactly as before.
export function groupingsLayoutFields(groupings = null) {
  return groupings ? { groupings } : {};
}

// `pattern.sidesMirrored` defaults to true and is written only when false.
export function sidesMirroredPatternFields(sidesMirrored = true) {
  return sidesMirrored === false ? { sidesMirrored: false } : {};
}

function normalizeProjectId(value, fallback = createProjectId()) {
  const clean = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || fallback;
}

export const DEFAULT_SYM_SETTINGS = {
  enabled: false,
  type: 'none',
  count: 8,
  slices: 6,
  phase: 0,
  twist: 0,
  seam: 0.1,
  center: { x: 0.5, y: 0.5 },
  guide: {
    mode: 'fold',
    axis: { x1: 0.5, y1: 0.08, x2: 0.5, y2: 0.92 },
  },
};

export function defaultStandaloneController(overrides = {}) {
  const runtimeMode = STANDALONE_RUNTIME_MODES.includes(overrides.runtimeMode)
    ? overrides.runtimeMode
    : DEFAULT_STANDALONE_RUNTIME_MODE;
  const defaultLook = normalizeCardVisualLook(overrides.defaultLook);
  const looks = normalizeSavedLooks(overrides.looks || []);
  const sequenceAssets = normalizePatternLabSequenceAssets(overrides.sequenceAssets);
  const activeSequenceAssetId = sequenceAssets.some(asset => asset.id === overrides.activeSequenceAssetId)
    ? overrides.activeSequenceAssetId
    : '';
  const controls = {
    ...DEFAULT_STANDALONE_CONTROLS,
    ...(overrides.controls || {}),
    encoder: {
      ...DEFAULT_STANDALONE_CONTROLS.encoder,
      ...(overrides.controls?.encoder || {}),
    },
  };
  const rawCycleIds = Array.isArray(overrides.controls?.encoder?.patternCycleIds)
    ? overrides.controls.encoder.patternCycleIds
    : [];
  const hasConfiguredCycle = rawCycleIds.length > 0 && !isDefaultPatternCycle(rawCycleIds);
  const rawPlaylist = isImplicitDefaultPatternPlaylist(overrides.playlist) ? [] : overrides.playlist;
  const playlist = normalizeCardPlaylist(rawPlaylist, {
    savedLooks: looks,
    sequenceAssets,
    fallbackPatternIds: hasConfiguredCycle
      ? [defaultLook.patternId, ...rawCycleIds]
      : [],
    allowEmpty: true,
  });
  return {
    runtimeMode,
    outputs: overrides.outputs || DEFAULT_STANDALONE_OUTPUTS,
    controls: {
      ...controls,
      encoder: {
        ...controls.encoder,
        // The same rule every writer uses (Patterns, Playlist, section looks):
        // each enabled entry's own id, saved looks included. Loading with the
        // pattern-only legacy rule dropped saved looks from the dial cycle on
        // every reload, so a project changed just by being opened and could
        // never match the card holding it (interruption tests D1/D2,
        // todo/plans/practice-card-interruptions.md).
        patternCycleIds: derivePlaylistLookIds(playlist),
      },
    },
    led: {
      ...DEFAULT_STANDALONE_LED,
      ...(overrides.led || {}),
      // `led.type` already round-trips through this spread, so no schema
      // migration is needed — projects saved before the chipset picker simply
      // keep the type they were saved with. Normalising here stops an edited
      // or corrupt file persisting a chipset the card would reject.
      type: normalizeCardLedType(overrides.led?.type, DEFAULT_STANDALONE_LED.type),
      // Power is a recommendation, never a limit (Adrian, 2026-12-02): every
      // project carries the firmware's own ceiling so a new card never dims
      // for power. A card that already holds a ceiling keeps it on save
      // (keepCardPowerCeiling in cardPushClient.js; Adrian, 2026-12-04), so a
      // save never changes it silently.
      maxMilliamps: NO_POWER_LIMIT_MILLIAMPS,
    },
    defaultLook,
    activeLookId: String(overrides.activeLookId || ''),
    looks,
    activeSequenceAssetId,
    sequenceAssets,
    playlist,
  };
}

export function createDefaultProject() {
  const defaultStrips = createDefaultCircleLayout();
  return {
    version: PROJECT_VERSION,
    id: createProjectId(),
    name: 'Untitled Project',
    // Provenance marker (defect C1b) — see normalizeProjectOrigin above.
    // null for every ordinary project; only a card reconstruction sets it.
    origin: null,
    expressionScenes: createEmptyExpressionScenes(),
    // What each of the card's four physical ports carries — strip, control, or
    // nothing. Top-level rather than inside `layout` because it describes the
    // card's hardware, not the artwork, and discovery records it before any
    // layout exists.
    portRoles: defaultPortRoles(),
    layout: {
      strips: defaultStrips,
      starterPending: true,
      viewBox: '0 0 640 400',
      svgText: null,
      hidden: {},
      layers: [],
      density: 60,
      pxPerMm: 3.7795,
      editCounts: {},
      layerGroups: [],
      // Symmetry: absent, or two/four "sides" of strips (lib/pieceSymmetry.js),
      // written after this key only when set. The v1 `mirrorSets` are migrated
      // on load; the key stays as an empty tombstone (symmetryLayoutFields).
      mirrorSets: [],
      layerOrder: [],
      patchBoard: createDefaultPatchBoard(defaultStrips),
      wiring: makeDefaultWiring(defaultStrips),
    },
    pattern: {
      activePatternId: 'aurora',
      palette: PALETTE_DEFAULT,
      masterSpeed: 1,
      masterBrightness: 1,
      masterSaturation: 1,
      masterHueShift: 0,
      gammaEnabled: false,
      gammaValue: 2.2,
      patternParams: {},
      bpm: 120,
      symSettings: DEFAULT_SYM_SETTINGS,
      motionSmoothing: 'soft',
      // `sidesMirrored` (the live choice for the look being edited: do the
      // sides mirror each other or play their own patterns) is absent = true,
      // and only written when false (sidesMirroredPatternFields).
    },
    show: {
      duration: 600,
    },
    live: {
      quantize: 'free',
      recording: false,
    },
    devices: {
      wledIp: '',
      segmentMap: {},
      physicalControls: DEFAULT_WLED_PHYSICAL_CONTROLS,
      controllerProfiles: [],
      activeControllerId: '',
      // A new project plays screen-matched colour (gamma 2.2), so a pale
      // colour like Ember's gold stays gold on the strip instead of reading
      // white (2026-12-04). Saved projects keep what they hold, so a card
      // already installed still matches; Card Home's Strip colour row
      // switches them over.
      standaloneController: defaultStandaloneController({ led: { outputGammaEnabled: true } }),
    },
  };
}

function migrateSavedSectionAssignments(controller, identities) {
  if (!Array.isArray(controller?.looks)) return controller;
  const destinations = new Map();
  const sources = new Map();
  for (const [before, after] of identities) {
    const source = sectionLookKey(before);
    const destination = sectionLookKey(after);
    if (!source || !destination) continue;
    if (!destinations.has(source)) destinations.set(source, new Set());
    if (!sources.has(destination)) sources.set(destination, new Set());
    destinations.get(source).add(destination);
    sources.get(destination).add(source);
  }

  const looks = [];
  for (const look of controller.looks) {
    const field = look?.sectionLooks ? 'sectionLooks' : 'zones';
    const assignments = look?.[field];
    if (!assignments || typeof assignments !== 'object') {
      looks.push(look);
      continue;
    }

    // Check raw entries before normalization can collapse distinct keys.
    const remapped = new Map();
    for (const [id, appearance] of Object.entries(assignments)) {
      const key = sectionLookKey(id);
      if (!key) continue;
      const candidates = destinations.get(key);
      if (candidates?.size > 1) return null;
      const destination = candidates?.values().next().value ?? key;
      const previousOwners = sources.get(destination);
      if (remapped.has(destination) || previousOwners?.size > 1) return null;
      if (!candidates && previousOwners) return null;
      remapped.set(destination, appearance);
    }
    looks.push({ ...look, [field]: Object.fromEntries(remapped) });
  }
  return { ...controller, looks };
}

// Move legacy strips onto their own `strip-<n>` id namespace. Historically a
// strip reused its source layer/path id as its own id, forcing every consumer to
// guess whether an id meant a layer or a strip. This rewrites strip ids and every
// reference to them (patch ids, patch `source.stripId`, chain `rowIds`, strip
// group members, and the strip-keyed `hidden` flags) atomically from a single
// old→new map, recording the old id as `sourceLayerId` so callers can recover the
// artwork a strip came from.
//
// Runs BEFORE the chain alignment below so the chain migration sees final ids.
export function migrateStripIdNamespace(project) {
  const layout = project?.layout;
  if (!layout || !Array.isArray(layout.strips) || !layout.strips.length) return project;
  layout.strips = layout.strips.map(strip => ({
    ...strip,
    closed: isClosedPathData(strip.pathData, strip.closed ?? strip.isClosed),
  }));

  const strips = layout.strips;
  // The generated default circle layout owns a stable synthetic id namespace
  // (`default-outer-circle`, …) that flashed cards address by zone id. It never
  // collided with the artwork layer namespace, so it needs no remap — and
  // renaming it would silently change every default card's zone ids.
  if (isDefaultCircleLayout(strips)) return project;

  const isNamespaced = id => typeof id === 'string' && /^strip-\d+$/.test(id);

  // Seed the sequence past any strips already on the namespace so ids stay unique.
  let seq = 0;
  for (const strip of strips) {
    const match = /^strip-(\d+)$/.exec(strip?.id || '');
    if (match) seq = Math.max(seq, Number(match[1]));
  }

  const oldToNew = new Map();
  for (const strip of strips) {
    if (!strip || typeof strip.id !== 'string' || isNamespaced(strip.id)) continue;
    if (oldToNew.has(strip.id)) continue;
    seq += 1;
    oldToNew.set(strip.id, `strip-${seq}`);
  }
  if (!oldToNew.size) return project;

  const board = layout.patchBoard;
  const patchIdMap = new Map();
  const patches = Array.isArray(board?.patches) ? board.patches : [];
  for (const patch of patches) {
    const src = patch?.source;
    if (src?.type !== 'strip' || !oldToNew.has(src.stripId)) continue;
    const oldPrefix = `patch-${src.stripId}`;
    if (typeof patch.id !== 'string') continue;
    if (patch.id !== oldPrefix && !patch.id.startsWith(`${oldPrefix}-`)) continue;
    if (patches.some(other => other !== patch && other?.id === patch.id)) return null;
    const suffix = patch.id.slice(oldPrefix.length);
    patchIdMap.set(patch.id, `patch-${oldToNew.get(src.stripId)}${suffix}`);
  }

  // Include identities that stay put so a rename cannot steal an override
  // from an existing patch, group, or symmetry side with the same key.
  const controller = project.devices?.standaloneController;
  const sides = normalizeSymmetry(layout.symmetry, strips)?.sides || [];
  const groups = Array.isArray(layout.layerGroups) ? layout.layerGroups : [];
  const identities = [
    ...strips.map(({ id }) => [id, oldToNew.get(id) ?? id]),
    ...patches.filter(patch => patch?.source?.type === 'strip')
      .map(({ id }) => [id, patchIdMap.get(id) ?? id]),
    ...sides.map(({ id }) => [id, id]),
    ...groups.map(group => group?.groupId || group?.id).map(id => [id, id]),
  ];
  const migratedController = migrateSavedSectionAssignments(controller, identities);
  if (migratedController === null) return null;
  if (controller) project.devices.standaloneController = migratedController;

  // 1. Preserve the artwork identity and move each legacy strip.
  for (const strip of strips) {
    const next = oldToNew.get(strip.id);
    if (!next) continue;
    if (strip.sourceLayerId == null && strip.sourcePathId == null) {
      strip.sourceLayerId = strip.id;
    }
    strip.id = next;
  }

  // 2. Rewrite patch IDs, strip references, and chain rows together.
  if (Array.isArray(board?.patches)) {
    layout.patchBoard = {
      ...board,
      patches: patches.map(patch => {
        const src = patch?.source;
        if (src?.type !== 'strip' || !oldToNew.has(src.stripId)) return patch;
        return {
          ...patch,
          id: patchIdMap.get(patch.id) ?? patch.id,
          source: { ...src, stripId: oldToNew.get(src.stripId) },
        };
      }),
      ...(patchIdMap.size && Array.isArray(board.chains) ? {
        chains: board.chains.map(chain => Array.isArray(chain.rowIds)
          ? { ...chain, rowIds: chain.rowIds.map(rowId => patchIdMap.get(rowId) ?? rowId) }
          : chain),
      } : {}),
    };
  }
  const wiring = layout.wiring;
  if (wiring && Array.isArray(wiring.runs)) {
    for (const run of wiring.runs) {
      if (run?.type === 'strip' && oldToNew.has(run.source?.stripId)) run.source.stripId = oldToNew.get(run.source.stripId);
    }
  }

  // 3. Strip group members reference a strip by `stripId`; path members carry no
  //    stripId, so only strip members are remapped. (Their `pathId`/`layerId`
  //    stay the old id — that is exactly the source key.)
  if (Array.isArray(layout.layerGroups)) {
    for (const group of layout.layerGroups) {
      if (!Array.isArray(group?.members)) continue;
      for (const member of group.members) {
        if (member && oldToNew.has(member.stripId)) {
          member.stripId = oldToNew.get(member.stripId);
        }
      }
    }
  }

  // Connected-section metadata is browser-only, but its member identity must
  // move in the same transaction as the flat runtime strips. Leaving the old
  // artwork id here makes an otherwise valid saved family disappear on reload.
  if (Array.isArray(layout.sectionFamilies)) {
    for (const family of layout.sectionFamilies) {
      if (!family || typeof family !== 'object') continue;
      family.parentId = oldToNew.get(family.parentId) ?? family.parentId;
      if (Array.isArray(family.memberIds)) {
        family.memberIds = family.memberIds.map(id => oldToNew.get(id) ?? id);
      }
      if (family.memberGeometry && typeof family.memberGeometry === 'object') {
        family.memberGeometry = Object.fromEntries(Object.entries(family.memberGeometry)
          .map(([id, signature]) => [oldToNew.get(id) ?? id, signature]));
      }
    }
  }

  // Symmetry sides (and any v1 mirror sets still awaiting migration) hold strip
  // ids; they move with every other strip reference.
  if (layout.symmetry && typeof layout.symmetry === 'object') {
    layout.symmetry = remapSymmetryStripIds(layout.symmetry, oldToNew);
  }
  if (Array.isArray(layout.mirrorSets)) {
    layout.mirrorSets = remapMirrorSetStripIds(layout.mirrorSets, oldToNew);
  }

  // Layer groupings hold strip ids in their layers and per-strip looks.
  if (layout.groupings && typeof layout.groupings === 'object') {
    layout.groupings = remapGroupingsStripIds(layout.groupings, oldToNew);
  }

  // 4. `hidden` is a shared namespace: a legacy strip and its source layer/path
  //    shared one key. Copy the flag onto the new strip key while KEEPING the old
  //    one so the artwork keeps its hidden state (editCounts stays with the layer
  //    and is left untouched).
  if (layout.hidden && typeof layout.hidden === 'object') {
    for (const [oldId, newId] of oldToNew) {
      if (Object.prototype.hasOwnProperty.call(layout.hidden, oldId)) {
        layout.hidden[newId] = layout.hidden[oldId];
      }
    }
  }

  return project;
}

// Canonical migration choke point. A saved chain is physical truth and must
// retain its order; normalization only removes invalid row references and
// synthesizes strip order when no saved physical chain exists.
function alignChainToStripOrder(project) {
  if (!migrateStripIdNamespace(project)) return null;
  project.devices.standaloneController = defaultStandaloneController(project.devices.standaloneController);
  const layout = project?.layout;
  if (!layout || !Array.isArray(layout.strips)) return project;
  const kaleidoscopeWarnings = [];
  const processedKaleidoscopeStripIds = new Set(
    layout.strips
      .filter(strip => Object.prototype.hasOwnProperty.call(strip || {}, 'kaleidoscope'))
      .map(strip => String(strip.id || '')),
  );
  layout.strips = layout.strips.map(strip => {
    if (!Object.prototype.hasOwnProperty.call(strip || {}, 'kaleidoscope')) return strip;
    const normalized = normalizeKaleidoscope(strip.kaleidoscope, Number(strip.pixelCount ?? strip.pixels?.length));
    if (normalized.enabled) return { ...strip, kaleidoscope: normalized.value };
    const { kaleidoscope: _discarded, ...clean } = strip;
    if (normalized.errors.length) {
      const first = normalized.errors[0];
      kaleidoscopeWarnings.push({
        scope: 'kaleidoscope',
        stripId: String(strip.id || ''),
        code: first.code,
        message: `${strip.name || strip.id || 'Strip'}: ${first.message}`,
      });
    }
    return clean;
  });
  // v1 mirror sets become symmetry once (one set of 2 or 4 members -> that many
  // sides) and their contents are never written again. A project that already
  // has symmetry keeps it; sets are discarded. Strips that no longer exist leave
  // their side on load; a side left empty is kept so the owner can refill it
  // (the compiler ignores a symmetry that does not hold together and says why).
  // Shape: see symmetryLayoutFields. `mirrorSets` is reset in place so it keeps
  // its old key position, and the symmetry keys exist only when they are set.
  const legacyMirrorSets = layout.mirrorSets;
  const symmetry = layout.symmetry
    ? normalizeSymmetry(layout.symmetry, layout.strips)
    : Array.isArray(legacyMirrorSets) && legacyMirrorSets.length
      ? migrateMirrorSetsToSymmetry(legacyMirrorSets, layout.strips)
      : null;
  layout.mirrorSets = [];
  if (symmetry) layout.symmetry = symmetry;
  else delete layout.symmetry;
  if (layout.symmetryOfferDismissed === true) layout.symmetryOfferDismissed = true;
  else delete layout.symmetryOfferDismissed;
  // Layer groupings: normalised against the live strips (an unknown strip is
  // dropped), and the key is absent unless the record carries a choice.
  const groupings = groupingsForProject(layout.groupings, layout.strips);
  if (groupings) layout.groupings = groupings;
  else delete layout.groupings;
  const extantStripIds = new Set(layout.strips.map(strip => String(strip.id || '')));
  layout.projectWarnings = [
    ...(Array.isArray(layout.projectWarnings)
      ? layout.projectWarnings.filter(warning => (
        warning?.scope !== 'kaleidoscope'
        || (extantStripIds.has(String(warning.stripId || ''))
          && !processedKaleidoscopeStripIds.has(String(warning.stripId || '')))
      ))
      : []),
    ...kaleidoscopeWarnings,
  ];
  const rawPatchBoard = layout.patchBoard;
  const rawDataWireCount = Number(rawPatchBoard?.dataWireCount);
  const hasExplicitDataWireCount = Number.isInteger(rawDataWireCount) && rawDataWireCount >= 1 && rawDataWireCount <= CARD_HARDWARE_CONTRACT.maxOutputs;
  const savedWiringOutputCount = Array.isArray(layout.wiring?.outputs) && layout.wiring.outputs.length
    ? layout.wiring.outputs.length
    : 0;
  const configuredOutputCount = (project.devices?.standaloneController?.outputs || [])
    .filter(output => Number(output?.pixels ?? output?.pixelCount) > 0)
    .length;
  // Saved wiring outputs are the physical truth. Count metadata is a UI-owned
  // declaration, but it may lag behind an older or partially saved project and
  // must never cause migration to add/remove outputs or remap GPIOs.
  const inferredDataWireCount = savedWiringOutputCount || (hasExplicitDataWireCount
    ? rawDataWireCount
    : configuredOutputCount || DEFAULT_DATA_WIRE_COUNT);
  const ambiguousPhysicalOutputs = !hasExplicitDataWireCount && !savedWiringOutputCount && !configuredOutputCount;
  layout.patchBoard = migrateChainToStripOrder(
    normalizePatchBoard(rawPatchBoard, layout.strips),
    layout.strips,
  );
  layout.wiring = normalizeWiring(migrateWiring(layout.wiring, layout.strips, layout.patchBoard, {
    pin: project.devices?.standaloneController?.outputs?.[0]?.pin,
    outputs: project.devices?.standaloneController?.outputs,
  }));
  // Wiring outputs are the canonical physical declaration. Keep the legacy
  // patch-board metadata synchronized for old saves without allowing a stale
  // duplicate count to recreate, remove, or repin an output.
  layout.patchBoard.dataWireCount = layout.wiring.outputs.length || inferredDataWireCount;
  layout.patchBoard.dataWireCountNeedsReview = rawPatchBoard?.dataWireCountNeedsReview === true || ambiguousPhysicalOutputs;
  if (layout.wiring.outputs.length !== inferredDataWireCount) {
    // Never invent a GPIO/output to make legacy metadata line up. The existing
    // physical topology remains authoritative until the user reviews it.
    layout.patchBoard.dataWireCountNeedsReview = true;
  }
  return project;
}

export function migrateProject(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (FOREIGN_PROJECT_FORMATS.has(String(data.format || ''))) return null;
  const current = data.version === PROJECT_VERSION;
  const legacy = data.version === 1 || data.version === 2;
  if (!current && !legacy) return null;
  const layout = current ? data.layout : data;
  if (layout != null && (typeof layout !== 'object' || Array.isArray(layout))) return null;
  if (layout?.strips !== undefined && !Array.isArray(layout.strips)) return null;
  if (layout?.layers !== undefined && !Array.isArray(layout.layers)) return null;
  const candidateStrips = layout?.strips;
  if (Array.isArray(candidateStrips)) {
    const ids = new Set();
    for (const strip of candidateStrips) {
      const id = String(strip?.id || '');
      if (!id || ids.has(id)) return null;
      ids.add(id);
    }
  }
  const base = createDefaultProject();

  if (data.version === PROJECT_VERSION) {
    const pattern = { ...base.pattern, ...(data.pattern || {}) };
    pattern.motionSmoothing = normalizeMotionSmoothing(pattern.motionSmoothing);
    if (pattern.sidesMirrored === false) pattern.sidesMirrored = false;
    else delete pattern.sidesMirrored;
    return withCardBinding(alignChainToStripOrder({
      ...base,
      ...data,
      id: normalizeProjectId(data.id || data.projectId, base.id),
      // Defect C1b: normalized explicitly (not left to the `...data` spread
      // above) so a hand-edited or corrupt save can never carry an
      // unrecognized shape into projectCopyKind's `origin.kind` check.
      origin: normalizeProjectOrigin(data.origin),
      expressionScenes: normalizeExpressionScenesForProject(data.expressionScenes),
      // Normalized rather than spread through, so every loaded project is
      // guaranteed one complete entry per contract pin even when the save
      // predates the field or was hand-edited.
      portRoles: normalizePortRoles(data.portRoles),
      layout: {
        ...base.layout,
        ...(data.layout || {}),
        starterPending: data.layout?.starterPending === true,
        wiring: data.layout?.wiring ?? null,
      },
      pattern: { ...pattern, symSettings: { ...base.pattern.symSettings, ...(pattern.symSettings || {}) } },
      // The retired show-timeline model (clips/transitions/cues/autoLanes) is
      // tolerated on an old envelope but never picked up: only `duration`
      // round-trips, so a save can never carry the stale keys forward.
      show: { duration: data.show?.duration ?? base.show.duration },
      live: { ...base.live, ...(data.live || {}) },
      devices: {
        ...base.devices,
        ...(data.devices || {}),
        physicalControls: normalizeWledPhysicalControls(data.devices?.physicalControls),
        standaloneController: data.devices?.standaloneController || {},
      },
    }));
  }

  if (data.version === 1 || data.version === 2) {
    return alignChainToStripOrder({
      ...base,
      version: PROJECT_VERSION,
      id: normalizeProjectId(data.id || data.projectId, base.id),
      name: data.name || data.projectName || base.name,
      // v1/v2 saves predate both port roles and the origin marker (defect
      // C1b) entirely, so both land on defaults.
      origin: null,
      expressionScenes: createEmptyExpressionScenes(),
      portRoles: normalizePortRoles(data.portRoles),
      layout: {
        ...base.layout,
        starterPending: false,
        strips: data.strips || [],
        viewBox: data.viewBox || base.layout.viewBox,
        svgText: data.svgText ?? base.layout.svgText,
        hidden: data.hidden || {},
        layers: data.layers || [],
        density: data.density || base.layout.density,
        pxPerMm: data.pxPerMm || base.layout.pxPerMm,
        editCounts: data.editCounts || {},
        layerGroups: data.layerGroups || [],
        wiring: null,
        layerOrder: data.layerOrder || (data.layers || []).map(l => ({ type: 'layer', id: l.layerId })),
        patchBoard: data.patchBoard || null,
      },
      pattern: {
        ...base.pattern,
        activePatternId: data.activePatternId || base.pattern.activePatternId,
        palette: data.palette?.length ? data.palette : base.pattern.palette,
        masterSpeed: data.masterSpeed ?? base.pattern.masterSpeed,
        masterBrightness: data.masterBrightness ?? base.pattern.masterBrightness,
        masterSaturation: data.masterSaturation ?? base.pattern.masterSaturation,
        masterHueShift: data.masterHueShift ?? base.pattern.masterHueShift,
        gammaEnabled: data.gammaEnabled ?? base.pattern.gammaEnabled,
        gammaValue: data.gammaValue ?? base.pattern.gammaValue,
        patternParams: data.patternParams || {},
        bpm: data.bpm || base.pattern.bpm,
        symSettings: data.symSettings ? { ...base.pattern.symSettings, ...data.symSettings } : base.pattern.symSettings,
        motionSmoothing: normalizeMotionSmoothing(data.motionSmoothing || base.pattern.motionSmoothing),
      },
      // Legacy v1/v2 saves may carry showClips/clips/showCues/cues/autoLanes
      // from the retired show-timeline model; they are read here only to be
      // dropped, never assigned onto `show`, so nothing resaves them.
      show: {
        duration: data.showDuration || data.duration || base.show.duration,
      },
      live: {
        ...base.live,
        quantize: data.liveQuantize || base.live.quantize,
        recording: data.liveRecording || false,
      },
      devices: {
        ...base.devices,
        wledIp: data.wledIp || '',
        segmentMap: data.wledSegmentMap || {},
        physicalControls: normalizeWledPhysicalControls(data.devices?.physicalControls),
        standaloneController: data.devices?.standaloneController || {},
      },
    });
  }

  return null;
}

export function resolveStartupProject({
  savedProject = null,
  legacyProject = null,
  legacyLayoutProject = null,
} = {}) {
  const saved = migrateProject(savedProject);
  const legacy = migrateProject(legacyProject);
  const legacyLayout = migrateProject(legacyLayoutProject);
  const project = saved || legacy || createDefaultProject();

  if (!legacyLayout?.layout) return project;

  const savedArtwork = typeof project.layout?.svgText === 'string' && project.layout.svgText.trim();
  const savedController = savedProject?.devices?.standaloneController;
  const hasSavedContent = savedController?.looks?.length || savedController?.sequenceAssets?.length
    || savedProject?.expressionScenes?.scenes?.length || (Array.isArray(savedController?.playlist)
      && savedController.playlist.length > 0 && !isImplicitDefaultPatternPlaylist(savedController.playlist));
  const projectHasWork = Boolean(savedArtwork) || savedProject?.layout?.starterPending === false || hasSavedContent
    || (Array.isArray(project.layout?.strips) && project.layout.strips.length > 0
      && !isDefaultCircleLayout(project.layout.strips));
  // A legacy layout made only of generated default-circle strips is a
  // placeholder, not drawn work worth rescuing — the same rule projectHasWork
  // applies above. Rescuing it would also repeat on EVERY boot (the merged
  // strips stay generated, so projectHasLayout stays false), and each merge
  // clobbers the saved patch board with a legacy-migrated one whose
  // dataWireCountNeedsReview was re-derived as true — resurrecting the
  // "Older project" GPIO banner after the user already dismissed it.
  const legacyHasLayout = Array.isArray(legacyLayout.layout?.strips) &&
    legacyLayout.layout.strips.length > 0 &&
    !isDefaultCircleLayout(legacyLayout.layout.strips);

  if (!projectHasWork && legacyHasLayout) {
    return {
      ...project,
      layout: {
        ...project.layout,
        ...legacyLayout.layout,
      },
    };
  }

  return project;
}

export function toLegacyProject(project) {
  const p = migrateProject(project);
  if (!p) return null;
  const { projectWarnings: _projectWarnings, strips, ...legacyLayout } = p.layout;
  return {
    version: 2,
    projectId: p.id,
    name: p.name,
    ...legacyLayout,
    strips: strips.map(({ kaleidoscope: _kaleidoscope, ...strip }) => strip),
    activePatternId: p.pattern.activePatternId,
    palette: p.pattern.palette,
    masterSpeed: p.pattern.masterSpeed,
    masterBrightness: p.pattern.masterBrightness,
    masterSaturation: p.pattern.masterSaturation,
    masterHueShift: p.pattern.masterHueShift,
    gammaEnabled: p.pattern.gammaEnabled,
    gammaValue: p.pattern.gammaValue,
    patternParams: p.pattern.patternParams,
    bpm: p.pattern.bpm,
    symSettings: p.pattern.symSettings,
    motionSmoothing: p.pattern.motionSmoothing,
    showDuration: p.show.duration,
    liveQuantize: p.live.quantize,
    liveRecording: p.live.recording,
  };
}
