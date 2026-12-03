import { getProjectStackReview, getProjectStackCompatibility } from './projectStacks.js';
import { DEFAULT_CARD_CONTROLS, DEFAULT_CARD_LED, DEFAULT_CARD_PATTERN_BANK, makeCardRuntimePackage, patchBoardToZones } from './cardRuntimeContract.js';
import { DEFAULT_STANDALONE_OUTPUTS, deriveStandaloneOutputsFromStrips, normalizeStandaloneOutputs, totalStandalonePixels } from './standaloneController.js';
import { normalizeCardVisualLook } from './cardVisualLook.js';
import { getCardPatternById, getCardPatternRuntimeId, orderedCardPatterns } from './cardPatternBank.js';
import { arrangementCardZones, arrangementCardZoneSets, CardArrangementError, compLookZones, zonesGeometryKey } from './cardArrangement.js';
import { normalizeGroupings } from './groupings.js';
import { applySavedLookToPatchBoard, deriveSectionTargets, findSavedSectionLook, normalizeSavedLooks } from './sectionLookModel.js';
import { chainAddressCount } from './patchBoard.js';
import { sideFlipped } from './pieceSymmetry.js';
import { compileWiring } from './wiringCompiler.js';
import { colorJourneyLayoutKey, compileColorJourneyNativeRecipe, normalizeStoredNativeColorJourney } from './colorJourneyNative.js';
import {
  buildCardPlaylistConfig,
  CARD_PLAYLIST_LIMIT,
  derivePlaylistLookIds,
  isDefaultPatternCycle,
  isImplicitDefaultPatternPlaylist,
  normalizeCardPlaylist,
  normalizePlaylistTiming,
  normalizePlaylistTuning,
} from './cardPlaylist.js';
import { compileShapeNativeRecipe, isShapePatternId, runtimeConfigUsesShape, shapeMapMediaAsset, shapeMapRef } from './shapePatternNative.js';
import { normalizePatternLabSequenceAssets } from './patternLabHandoff.js';

export function totalProjectPixels(strips = []) {
  return strips.reduce((sum, strip) => sum + (strip.pixels?.length || strip.pixelCount || strip.leds || 0), 0);
}

export function totalPhysicalAddresses(patchBoard, strips = []) {
  const sourcePixels = totalProjectPixels(strips);
  return patchBoard ? Math.max(sourcePixels, chainAddressCount(patchBoard, strips)) : sourcePixels;
}

export function buildCardRuntimePackageFromProject({
  projectId = '',
  projectName = 'Lightweaver Piece',
  projectRevision,
  projectFingerprint,
  productionJobId,
  productionJobDigest,
  strips = [],
  patchBoard = null,
  wiring = null,
  compiledWiring = null,
  symmetry = null,
  sidesMirrored = true,
  symSettings = null,
  groupings = null,
  cardCapabilities = null,
  // Shape patterns (pack 1): the LED position table the save path built
  // (cardShapeMap.js, async) as { sha256, count, bytes }, and the colours the
  // preview uses. Without a table the config still builds; the card client
  // refuses to send it (assertCardShapeSupport).
  shapeMap = null,
  palette = null,
  standaloneController = {},
} = {}) {
  const usesKaleidoscope = strips.some(strip => strip?.kaleidoscope?.enabled === true);
  if (usesKaleidoscope && !compiledWiring && !wiring) {
    throw new Error('Kaleidoscope card setup requires current project wiring so its standalone mapping can be compiled safely.');
  }
  const compiled = compiledWiring || (wiring ? compileWiring({ wiring, strips, symmetry, groupings }) : null);
  if (compiled && !compiled.ok) throw new Error(compiled.errors.map(error => error.message).join(' '));
  const totalPixels = compiled?.totalPixels ?? totalPhysicalAddresses(patchBoard, strips);
  const configuredOutputs = standaloneController?.outputs || [];
  const configuredOutputPixels = totalStandalonePixels(configuredOutputs);
  // A freshly-created project carries the one-pixel controller default even
  // after artwork has been added. Treat output topology as intentional only
  // when it accounts for the actual project; otherwise derive it from strips.
  const explicitOutputLayout = configuredOutputPixels > 0
    && configuredOutputs.length > 0
    && (!totalPixels || configuredOutputPixels === totalPixels);
  const resolvedPixels = compiled
    ? compiled.totalPixels
    : explicitOutputLayout
    ? configuredOutputPixels
    : (totalPixels || configuredOutputPixels || DEFAULT_CARD_LED.pixels);
  const outputs = compiled?.outputs || resolveCardOutputs({
    strips,
    configuredOutputs,
    resolvedPixels,
  });
  const visualLook = normalizeCardVisualLook(standaloneController?.defaultLook);
  // Project-only Lab entries belong in Studio's Patterns library but have not
  // passed the card boundary. Exclude them before playlist normalization and
  // runtime compilation even if a stale or hand-edited project references one.
  const savedLooks = normalizeSavedLooks(standaloneController?.looks)
    .filter(look => look.projectOnly !== true);
  const sequenceAssets = normalizePatternLabSequenceAssets(standaloneController?.sequenceAssets);
  const legacyCycleIds = Array.isArray(standaloneController?.controls?.encoder?.patternCycleIds) &&
    !isDefaultPatternCycle(standaloneController.controls.encoder.patternCycleIds)
    ? standaloneController.controls.encoder.patternCycleIds
    : [];
  const rawPlaylist = isImplicitDefaultPatternPlaylist(standaloneController?.playlist)
    ? []
    : standaloneController?.playlist;
  for (const item of rawPlaylist || []) {
    if (item?.enabled === false || (item?.type !== 'sequence' && !item?.sequenceAssetId)) continue;
    const asset = sequenceAssets.find(candidate => candidate.id === item.sequenceAssetId);
    if (!asset?.mediaRef || asset.mediaRef.sha256 !== asset.manifest.lwseqSha256) {
      throw new Error(`Playlist recording “${item.label || item.sequenceAssetId}” has missing media. Restore the original project backup or record it again.`);
    }
  }
  const zones = compiled?.zones || (patchBoard ? patchBoardToZones(patchBoard, strips) : []);
  // Sides exist on the card only when the compiler kept the symmetry (it drops
  // one that breaks a rule) and produced a zone for every side.
  const appliedSymmetry = compiled?.ok && compiled.symmetry
    && compiled.symmetry.sides.every(side => zones.some(zone => zone.id === side.id))
    ? compiled.symmetry
    : null;
  const liveMirrored = appliedSymmetry ? sidesMirrored !== false : false;
  const sectionZones = zones.length ? mirrorSideZones(
    applyVisualLookDefaultsToZones(zones, patchBoard, visualLook, compiled, strips),
    appliedSymmetry,
    liveMirrored,
  ) : [{
    id: 'full-piece',
    label: 'Full Piece',
    patternId: getCardPatternRuntimeId(visualLook.patternId) || visualLook.patternId,
    brightness: visualLook.brightness,
    speed: visualLook.speed,
    hueShift: visualLook.hueShift,
    customHue: visualLook.customHue,
    customSaturation: visualLook.customSaturation,
    customBreathe: visualLook.customBreathe,
    breatheLowerPct: visualLook.breatheLowerPct,
    breatheUpperPct: visualLook.breatheUpperPct,
    breatheCycleSeconds: visualLook.breatheCycleSeconds,
    customDrift: visualLook.customDrift,
    ranges: [{ start: 0, count: resolvedPixels }],
  }];
  // Layout's active arrangement (lib/cardArrangement.js): layers play as one
  // line each, mirrors copy their source layer, so the wall matches the Layout
  // preview. Without one the card plays the sections exactly as before.
  let arrangement = compiled ? arrangementCardZones({ groupings: groupings ?? compiled.groupings ?? null, zones: sectionZones, compiled, playlist: rawPlaylist || [] }) : null;
  let runtimeZones = arrangement ? arrangement.zones : sectionZones;
  const arrangementRecord = groupings ?? compiled?.groupings ?? null;
  const playlist = normalizeCardPlaylist(rawPlaylist, {
    savedLooks,
    sequenceAssets,
    fallbackPatternIds: [visualLook.patternId, ...legacyCycleIds],
    groupingIds: arrangementRecord && typeof arrangementRecord === 'object'
      ? normalizeGroupings(arrangementRecord).groupings.map(grouping => grouping.id)
      : [],
  });
  // A playlist whose entries name different arrangements: the card holds a set
  // of zones for each (docs/layout-layers-design.md, "How it plays on the
  // card"). Only for a card that reports `lookZoneSets`; any other card, and
  // any playlist over one arrangement, takes the path above unchanged.
  const zoneSetPlan = compiled && Number(cardCapabilities?.lookZoneSets) >= 1 && !compiled.kaleidoscopeMappings?.length
    ? arrangementCardZoneSets({ groupings: groupings ?? compiled.groupings ?? null, zones: sectionZones, compiled, playlist })
    : null;
  if (zoneSetPlan) {
    arrangement = zoneSetPlan.base;
    runtimeZones = zoneSetPlan.baseZones;
  }
  // The playlist-wide "played on the card" settings (fadeMs, whether the card
  // auto-plays it) live at controls.playlist — see cardPlaylist.js's
  // normalizePlaylistTiming doc comment for why they are stored there rather
  // than as a bare standaloneController field.
  // A look's saved sections are the sections it had when saved: one target for
  // both sides when it mirrored them, one per side when it did not. Review each
  // look against the targets of its own mode, not the live one.
  const stackTargetsByMode = new Map();
  const stackTargetsFor = mirrored => {
    if (!stackTargetsByMode.has(mirrored)) {
      stackTargetsByMode.set(mirrored, deriveSectionTargets({
        strips, patchBoard, compiledWiring: compiled, symmetry: appliedSymmetry, sidesMirrored: mirrored, defaultLook: visualLook,
      }));
    }
    return stackTargetsByMode.get(mirrored);
  };
  const enabledComboItems = playlist.filter(item => item.type === 'combo' && item.enabled !== false);
  const needsSectionUpdate = look => getProjectStackReview(look, stackTargetsFor(look?.sidesMirrored !== false)).needsReview;
  for (const item of enabledComboItems) {
    const look = savedLooks.find(look => look.id === item.lookId);
    const compatibility = getProjectStackCompatibility(look);
    if (!compatibility.ok) throw new Error(compatibility.reason);
    if (needsSectionUpdate(look)) {
      const error = new Error(`Review sections for stack “${look.label}” before installation. The project sections have changed.`);
      error.code = 'stack-sections-changed';
      error.lookId = look.id;
      error.lookIds = [...new Set(enabledComboItems.map(entry => entry.lookId))].filter(id => {
        const candidate = savedLooks.find(saved => saved.id === id);
        return candidate && getProjectStackCompatibility(candidate).ok && needsSectionUpdate(candidate);
      });
      throw error;
    }
  }
  const compIds = new Set(playlist.filter(item => item.type === 'comp').map(item => item.id));
  const compGroupingOf = new Map(playlist.filter(item => item.type === 'comp').map(item => [item.id, item.groupingId]));
  const compArranged = new Map();
  const playlistTiming = normalizePlaylistTiming(standaloneController?.controls?.playlist);
  const playlistConfig = buildCardPlaylistConfig(playlist, savedLooks, playlistTiming, sequenceAssets);
  const looks = buildRuntimeLooksFromPlaylist({
    playlist,
    savedLooks,
    sequenceAssets,
    patchBoard,
    strips,
    runtimeZones: sectionZones,
    visualLook,
    compiled: Boolean(compiled),
    stackTargetsFor,
    compiledWiring: compiled,
    wiring,
    symSettings,
    symmetry: appliedSymmetry,
    palette,
    compZonesFor: groupingId => {
      const arranged = compLookZones({ groupings: arrangementRecord, groupingId, zones: sectionZones, compiled });
      if (arranged) compArranged.set(groupingId, arranged);
      return arranged;
    },
  }).map(look => {
    if (compIds.has(look.id)) {
      const setNumber = zoneSetPlan?.setOfEntry.get(look.id) || 0;
      // Comp zones are the arrangement's own, so on the live set they go as
      // they are; on another set they carry appearance only.
      if (!zoneSetPlan && zonesGeometryKey(runtimeZones) !== zonesGeometryKey(compArranged.get(compGroupingOf.get(look.id)))) {
        throw new CardArrangementError(
          'This playlist plays more than one arrangement, and this card has not been updated to hold them. Update the card, or keep the playlist to one arrangement.',
          'arrangement-set-unsupported',
        );
      }
      return setNumber
        ? { ...look, zones: zoneSetPlan.lookZones(setNumber, look.zones), zoneSet: setNumber }
        : look;
    }
    if (zoneSetPlan) {
      const setNumber = zoneSetPlan.setOfEntry.get(look.id) || 0;
      const zones = Array.isArray(look.zones) && look.zones.length ? zoneSetPlan.lookZones(setNumber, look.zones) : null;
      return { ...look, ...(zones ? { zones } : {}), ...(setNumber ? { zoneSet: setNumber } : {}) };
    }
    return arrangement && Array.isArray(look.zones) && look.zones.length
      ? { ...look, zones: arrangement.lookZones(look.zones) }
      : look;
  });
  // A plain startup look replaces every zone's pattern at boot. When sections
  // have different appearances, give a non-autoplay project a startup combo
  // that reproduces them. An enabled playlist deliberately chooses its own
  // first look and timing, so its startup selection remains authoritative.
  // A source-only line draws nothing, so its pattern never changes a thing.
  const drawnZones = runtimeZones.filter(zone => zone.sourceOnly !== true);
  const sectionLooks = zoneLooksFromZones(runtimeZones);
  const appearance = ({ id, label, mirrorOf, mirrorFlip, ...look }) => JSON.stringify(look);
  const hasIndependentLooks = new Set(sectionLooks.map(appearance)).size > 1;
  const firstPlainPattern = looks[0]?.preset;
  const plainStartupWouldChangeSections = drawnZones.some(zone => (
    zone.patternId !== firstPlainPattern || zone.blackout === true
  ));
  const hasAuthoredSectionLook = (patchBoard?.patches || []).some(patch => (
    patch.playback && Object.values(patch.playback).some(value => value !== undefined && value !== null)
  ));
  let startupPatternId = looks[0]?.id || visualLook.patternId;
  // An arrangement's layer looks are authored too: a plain first look would
  // replace them all at boot.
  if ((hasIndependentLooks || ((hasAuthoredSectionLook || arrangement) && plainStartupWouldChangeSections))
    && !playlistTiming.enabled && looks[0]?.mode !== 'combo') {
    if (looks.length >= CARD_PLAYLIST_LIMIT) {
      throw new RangeError('The card has no room for a combined startup look. Remove one playlist look and try again.');
    }
    if (sectionLooks.some(zone => isShapePatternId(zone.patternId))) throw shapeSectionError();
    const usedIds = new Set(looks.map(look => look.id));
    let id = 'lightweaver-section-layout';
    for (let suffix = 2; usedIds.has(id); suffix += 1) id = `lightweaver-section-layout-${suffix}`;
    looks.push({
      id,
      label: 'Current sections',
      mode: 'combo',
      preset: getCardPatternRuntimeId(visualLook.patternId) || visualLook.patternId,
      brightness: 1,
      zones: sectionLooks,
    });
    startupPatternId = id;
  }
  const requestedPatternIds = [
    visualLook.patternId,
    ...runtimeZones.map(zone => zone.patternId),
    ...looks.flatMap(look => [look.preset, ...(look.zones || []).map(zone => zone.patternId)]),
  ];
  const patterns = resolvePackagePatterns(standaloneController, requestedPatternIds);

  const runtimePackage = makeCardRuntimePackage({
    projectId,
    projectName,
    projectRevision,
    projectFingerprint,
    productionJobId,
    productionJobDigest,
    mode: 'website-flash',
    led: {
      type: standaloneController?.led?.type,
      pixels: resolvedPixels,
      colorOrder: standaloneController?.led?.colorOrder,
      brightnessLimit: standaloneController?.led?.brightnessLimit,
      maxMilliamps: standaloneController?.led?.maxMilliamps,
      outputGammaEnabled: standaloneController?.led?.outputGammaEnabled,
      outputGammaValue: standaloneController?.led?.outputGammaValue,
      calibration: standaloneController?.led?.calibration,
      outputs: outputs.length
        ? outputs.map((output, index) => ({
            id: output.id || `out${index + 1}`,
            name: output.name || `Output ${index + 1}`,
            pin: output.pin,
            pixels: output.pixels,
            direction: output.direction || 'forward',
            segments: output.segments || [{ id: `${output.id || `out${index + 1}`}-full`, count: output.pixels, direction: output.direction || 'forward' }],
          }))
        : undefined,
    },
    controls: cardSafeControls(standaloneController?.controls, playlist),
    patterns,
    looks,
    startupPatternId,
    zones: runtimeZones.map(zone => (isShapePatternId(zone.patternId) ? { ...zone, patternId: DEFAULT_CARD_PATTERN_BANK[0].id } : zone)),
    ...(zoneSetPlan ? { zoneSets: zoneSetPlan.zoneSets } : {}),
    kaleidoscopeMappings: compiled?.kaleidoscopeMappings,
    ...(shapeRefFor(shapeMap, looks) ? { shapeMap: shapeRefFor(shapeMap, looks) } : {}),
    syncZones: runtimeZones.length <= 1,
    playlist: playlistConfig,
  });
  const mediaAssets = playlist.filter(item => item.type === 'sequence' && item.enabled !== false)
    .map(item => sequenceAssets.find(asset => asset.id === item.sequenceAssetId));
  // The position table rides with the recordings: same upload, same "media
  // verified before the config" gate, uploaded before the config names it.
  const positions = runtimeConfigUsesShape({ looks }) ? shapeMapMediaAsset(shapeMap) : null;
  if (positions) mediaAssets.push(positions);
  return mediaAssets.length ? { ...runtimePackage, mediaAssets } : runtimePackage;
}

function shapeRefFor(shapeMap, looks) {
  return runtimeConfigUsesShape({ looks }) ? shapeMapRef(shapeMap) : null;
}

function shapeSectionError() {
  const error = new Error('A shape pattern plays across the whole piece. Use it on every section, or choose another pattern for the sections that differ.');
  error.code = 'shape-sections';
  return error;
}

function cardSafeControls(controls = {}, playlist = []) {
  const playlistLookIds = derivePlaylistLookIds(playlist);
  const playlistLookIdSet = new Set(playlistLookIds);
  const configuredCycleIds = Array.isArray(controls?.encoder?.patternCycleIds)
    ? controls.encoder.patternCycleIds
    : [];
  const safeConfiguredCycleIds = configuredCycleIds.filter(id => (
    (getCardPatternById(id) && getCardPatternById(id).shape !== true) || playlistLookIdSet.has(id)
  ));
  return {
    ...(controls || {}),
    encoder: {
      ...(controls?.encoder || {}),
      patternCycleIds: safeConfiguredCycleIds.length
        ? safeConfiguredCycleIds
        : playlistLookIds.length
        ? playlistLookIds
        : DEFAULT_CARD_CONTROLS.encoder.patternCycleIds,
    },
  };
}

function resolveCardOutputs({ strips = [], configuredOutputs = [], resolvedPixels = DEFAULT_CARD_LED.pixels } = {}) {
  const normalizedConfigured = normalizeStandaloneOutputs(configuredOutputs);
  const configuredPixelTotal = normalizedConfigured.reduce((sum, output) => sum + output.pixels, 0);
  const pixels = Math.max(1, Math.floor(Number(resolvedPixels) || DEFAULT_CARD_LED.pixels));

  if (normalizedConfigured.length > 0 && configuredPixelTotal === pixels) {
    return retainOutputTopology(normalizedConfigured, configuredOutputs);
  }

  const configuredPins = (configuredOutputs || []).map(output => ({ ...output, pixels: 0 }));
  const derivedOutputs = deriveStandaloneOutputsFromStrips(strips, configuredPins);
  const derivedPixelTotal = derivedOutputs.reduce((sum, output) => sum + output.pixels, 0);
  if (derivedOutputs.length > 0 && derivedPixelTotal === pixels) {
    return derivedOutputs;
  }

  const firstOutput = normalizedConfigured[0] || configuredOutputs[0] || DEFAULT_CARD_LED.outputs[0];
  return [{
    id: 'out1',
    name: 'Output 1',
    pin: firstOutput.pin ?? DEFAULT_CARD_LED.outputs[0].pin,
    pixels,
    direction: firstOutput.direction || 'forward',
    segments: firstOutput.segments || [{ id: 'out1-full', count: pixels, direction: firstOutput.direction || 'forward' }],
  }];
}

function retainOutputTopology(outputs, configuredOutputs) {
  return outputs.map((output, index) => {
    const source = configuredOutputs.find(candidate => candidate?.id === output.id) || configuredOutputs[index] || {};
    return {
      ...output,
      direction: source.direction || 'forward',
      segments: Array.isArray(source.segments) && source.segments.length
        ? source.segments.map((segment, segmentIndex) => ({
            id: segment.id || `${output.id}-segment-${segmentIndex + 1}`,
            count: segment.count,
            direction: segment.direction || 'forward',
          }))
        : [{ id: `${output.id}-full`, count: output.pixels, direction: source.direction || 'forward' }],
    };
  });
}

function resolvePackagePatterns(standaloneController = {}, requestedPatternIds = []) {
  const configuredCycle = standaloneController?.controls?.encoder?.patternCycleIds;
  const requested = Array.isArray(configuredCycle) &&
    configuredCycle.length &&
    !isDefaultPatternCycle(configuredCycle)
    ? configuredCycle
    : [];
  const ids = [
    ...requestedPatternIds,
    ...requested,
  ].filter(Boolean);
  return orderedCardPatterns(ids);
}

function buildRuntimeLooksFromPlaylist({
  playlist = [],
  savedLooks = [],
  sequenceAssets = [],
  patchBoard = null,
  strips = [],
  runtimeZones = [],
  visualLook = {},
  compiled = false,
  stackTargetsFor,
  compiledWiring = null,
  wiring = null,
  symSettings = null,
  symmetry = null,
  palette = null,
  compZonesFor = () => null,
} = {}) {
  const savedLookById = new Map(savedLooks.map(look => [look.id, look]));
  const sequenceAssetById = new Map(sequenceAssets.map(asset => [asset.id, asset]));

  // A shape pattern plays natively from a recipe (never as a preset), through
  // the same route as a colour journey: procedural, preset = the entry id, every
  // zone playing that id.
  const shapeLook = ({ id, label, patternId, zones, palette: lookPalette, brightness = 1 }) => ({
    id,
    label,
    mode: 'procedural',
    preset: id,
    brightness: 1,
    zones: zoneLooksFromZones(zones).map(zone => ({
      ...zone, patternId: id, brightness, speed: 1, hueShift: 0, customBreathe: false, customDrift: false,
    })),
    nativeRecipe: compileShapeNativeRecipe({ id, patternId, palette: lookPalette }),
  });

  const buildLook = item => {
      if (item.type === 'sequence') {
        const asset = sequenceAssetById.get(item.sequenceAssetId);
        if (!asset?.mediaRef) return null;
        return {
          id: item.id, label: item.label || asset.label,
          mode: 'sequence', file: asset.file, fps: asset.manifest.fps,
          loop: true, brightness: 1,
          bytes: asset.byteLength, sha256: asset.manifest.lwseqSha256,
        };
      }
      if (item.type === 'comp') {
        const arranged = compiled ? compZonesFor(item.groupingId) : null;
        if (!arranged) {
          throw new Error(`The comp "${item.label}" needs the project wiring and its arrangement. Set up the wiring, or take the comp out of the playlist.`);
        }
        if (arranged.some(zone => zone.sourceOnly !== true && isShapePatternId(zone.patternId))) throw shapeSectionError();
        const drawn = arranged.find(zone => zone.sourceOnly !== true);
        return {
          id: item.id,
          label: item.label,
          mode: 'combo',
          preset: drawn?.patternId || getCardPatternRuntimeId(visualLook.patternId) || visualLook.patternId,
          brightness: 1,
          zones: zoneLooksFromZones(arranged),
        };
      }
      if (item.type === 'combo') {
        const savedLook = savedLookById.get(item.lookId);
        if (!savedLook) return null;
        const comboDefault = normalizeCardVisualLook(savedLook.defaultLook);
        const lookMirrored = symmetry ? savedLook.sidesMirrored !== false : false;
        if (savedLook.patternLabRecipe?.base?.kind === 'color-journey') {
          const compiledNative = compileColorJourneyNativeRecipe({
            id: item.id,
            recipe: savedLook.patternLabRecipe,
            strips,
            wiring,
            compiledWiring,
            symSettings,
          });
          const retainedNative = savedLook.nativeRecipe
            && savedLook.nativeRecipeLayoutKey === colorJourneyLayoutKey({ strips, wiring })
            ? normalizeStoredNativeColorJourney(savedLook.nativeRecipe, runtimeZones.reduce((sum, zone) => sum + (zone.ranges || []).reduce((n, range) => n + range.count, 0), 0) || undefined)
            : null;
          return {
            id: item.id,
            label: item.label || savedLook.label,
            mode: 'procedural',
            preset: item.id,
            brightness: 1,
            zones: zoneLooksFromZones(mirrorSideZones(runtimeZones, symmetry, lookMirrored)).map(zone => ({
              ...zone,
              patternId: item.id,
              brightness: comboDefault.brightness,
              speed: 1,
              hueShift: 0,
              customBreathe: false,
              customDrift: false,
            })),
            nativeRecipe: retainedNative
              ? { ...compiledNative, journey: { ...retainedNative.journey, stops: compiledNative.journey.stops, easing: compiledNative.journey.easing, loop: compiledNative.journey.loop, motionSpeedMs: compiledNative.journey.motionSpeedMs, depth: compiledNative.journey.depth } }
              : compiledNative,
          };
        }
        if (isShapePatternId(comboDefault.patternId)) {
          return shapeLook({ id: item.id, label: item.label || savedLook.label, patternId: comboDefault.patternId,
            zones: mirrorSideZones(runtimeZones, symmetry, lookMirrored), palette, brightness: comboDefault.brightness });
        }
        const targetByZoneId = new Map(compiled ? stackTargetsFor(lookMirrored)
          .filter(target => target.kind === 'section').map(target => [target.zoneId, target]) : []);
        const effectiveZones = compiled
          ? mirrorSideZones(runtimeZones.map(zone => {
              // A mirrored look shows side 1's section look on every side.
              const sourceId = sideSourceZoneId(symmetry, zone.id, lookMirrored);
              const target = targetByZoneId.get(sourceId);
              const appearance = target && findSavedSectionLook(savedLook, target);
              return applyLookFieldsToZone(zone, appearance ? normalizeCardVisualLook(appearance) : comboDefault);
            }), symmetry, lookMirrored)
          : (() => {
              const comboBoard = applySavedLookToPatchBoard({ patchBoard, strips, savedLook });
              const comboZones = patchBoardToZones(comboBoard, strips);
              return comboZones.length
                ? applyVisualLookDefaultsToZones(comboZones, comboBoard, comboDefault)
                : runtimeZones.map(zone => applyLookFieldsToZone(zone, comboDefault));
            })();
        if (effectiveZones.some(zone => isShapePatternId(zone.patternId))) throw shapeSectionError();
        return {
          id: item.id,
          label: item.label || savedLook.label,
          mode: 'combo',
          preset: getCardPatternRuntimeId(comboDefault.patternId) || comboDefault.patternId,
          brightness: 1,
          zones: zoneLooksFromZones(effectiveZones),
        };
      }

      const pattern = getCardPatternById(item.patternId);
      if (!pattern) return null;
      if (pattern.shape === true) {
        return shapeLook({ id: item.id || pattern.id, label: item.label || pattern.label, patternId: pattern.id, zones: runtimeZones, palette });
      }
      const runtimePatternId = getCardPatternRuntimeId(pattern);
      return {
        id: item.id || pattern.id,
        label: item.label || pattern.label,
        mode: pattern.mode === 'preset' ? 'preset' : 'procedural',
        preset: runtimePatternId,
        brightness: 1,
      };
  };

  return (playlist || [])
    .filter(item => item?.enabled !== false)
    .map(item => tuneRuntimeLook(buildLook(item), item, runtimeZones))
    .filter(Boolean);
}

// An entry's own tuning (speed, colour shift, brightness) rides on the look's
// zones, because the card applies speed and hue per zone. A look with no zones
// (a plain pattern) gets the project's zones for this. Brightness only scales
// down. An untuned entry comes back untouched, so its config is unchanged.
export function tuneRuntimeLook(look, item, runtimeZones) {
  const tuning = normalizePlaylistTuning(item?.tuning);
  if (!look || !tuning) return look;
  if (look.mode === 'sequence' || look.nativeRecipe) return look;
  let zones = Array.isArray(look.zones) && look.zones.length ? look.zones : null;
  let plain = false;
  if (!zones) {
    const sourceZones = (runtimeZones || []).filter(zone => zone.sourceOnly !== true);
    if (!sourceZones.length) return look;
    // Keep each zone's mirror: a look zone's mirror replaces the zone's own on
    // the card, so dropping it here would stop a mirrored side copying.
    zones = zoneLooksFromZones(sourceZones.map(zone => ({ ...zone, patternId: look.preset })));
    plain = true;
  }
  const hueUnits = Math.round(tuning.hueShift * 256 / 360);
  const tuned = zones.map(zone => ({
    ...zone,
    speed: Math.min(3, Math.max(0.05, Math.round((Number(zone.speed ?? 1) * tuning.speed) * 1000) / 1000)),
    hueShift: Math.min(128, Math.max(-128, Math.round(Number(zone.hueShift ?? 0) + hueUnits))),
    brightness: Math.round(Math.min(1, Math.max(0, Number(zone.brightness ?? 1))) * tuning.brightness * 1000) / 1000,
  }));
  return { ...look, ...(plain ? { mode: 'combo' } : {}), zones: tuned };
}

function applyLookFieldsToZone(zone, look) {
  return {
    ...zone,
    patternId: getCardPatternRuntimeId(look.patternId) || look.patternId,
    brightness: look.brightness,
    speed: look.speed,
    hueShift: look.hueShift,
    customHue: look.customHue,
    customSaturation: look.customSaturation,
    customBreathe: look.customBreathe,
    breatheLowerPct: look.breatheLowerPct,
    breatheUpperPct: look.breatheUpperPct,
    breatheCycleSeconds: look.breatheCycleSeconds,
    customDrift: look.customDrift,
  };
}

// Which zone's section look a zone shows: its own, or (when the sides are
// mirrored) side 1's for every later side.
function sideSourceZoneId(symmetry, zoneId, mirrored) {
  if (!symmetry || !mirrored) return zoneId;
  const index = symmetry.sides.findIndex(side => side.id === zoneId);
  return index > 0 ? symmetry.sides[0].id : zoneId;
}

// Set `mirrorOf`/`mirrorFlip` on every side after the first when the sides are
// mirrored, and clear them otherwise (a zone spread from a live zone may carry
// stale ones). The look of a mirrored side is side 1's, so the card's copy step
// only ever restates what it already shows.
function mirrorSideZones(zones, symmetry, mirrored) {
  const sideIndex = new Map((symmetry?.sides || []).map((side, index) => [side.id, index]));
  return zones.map(zone => {
    const { mirrorOf: _mirrorOf, mirrorFlip: _mirrorFlip, ...rest } = zone;
    const index = sideIndex.get(zone.id);
    if (!mirrored || !(index > 0)) return rest;
    return { ...rest, mirrorOf: symmetry.sides[0].id, mirrorFlip: sideFlipped(symmetry, index) };
  });
}

function zoneLooksFromZones(zones = []) {
  return zones.map(zone => ({
    id: zone.id,
    label: zone.label,
    ...(zone.mirrorOf ? { mirrorOf: zone.mirrorOf, mirrorFlip: zone.mirrorFlip === true } : {}),
    patternId: zone.patternId,
    brightness: zone.brightness,
    speed: zone.speed,
    hueShift: zone.hueShift,
    customHue: zone.customHue,
    customSaturation: zone.customSaturation,
    customBreathe: zone.customBreathe,
    breatheLowerPct: zone.breatheLowerPct,
    breatheUpperPct: zone.breatheUpperPct,
    breatheCycleSeconds: zone.breatheCycleSeconds,
    customDrift: zone.customDrift,
  }));
}

function applyVisualLookDefaultsToZones(zones, patchBoard, visualLook, compiled = null, strips = []) {
  const patchesById = new Map((patchBoard?.patches || []).map(patch => [patch.id, patch]));
  const patchIdByZoneId = new Map(compiled?.ok ? deriveSectionTargets({
    strips, patchBoard, compiledWiring: compiled, sidesMirrored: false, defaultLook: visualLook,
  }).filter(target => target.kind === 'section').map(target => [target.zoneId, target.patchId]) : []);
  const playbackByPatchId = new Map((patchBoard?.patches || []).map(patch => [
    sanitizeId(patch.id || ''),
    patch.playback || {},
  ]));
  return zones.map(zone => {
    const patchId = patchIdByZoneId.get(zone.id);
    const playback = (patchId ? patchesById.get(patchId)?.playback : playbackByPatchId.get(zone.id)) || {};
    const displayPatternId = hasExplicit(playback.patternId) ? playback.patternId : visualLook.patternId;
    return {
      ...zone,
      patternId: getCardPatternRuntimeId(displayPatternId) || displayPatternId,
      brightness: hasExplicit(playback.brightness) ? playback.brightness : visualLook.brightness,
      speed: hasExplicit(playback.speed) ? playback.speed : visualLook.speed,
      hueShift: hasExplicit(playback.hueShift) ? playback.hueShift : visualLook.hueShift,
      customHue: hasExplicit(playback.customHue) ? playback.customHue : visualLook.customHue,
      customSaturation: hasExplicit(playback.customSaturation) ? playback.customSaturation : visualLook.customSaturation,
      customBreathe: hasExplicit(playback.customBreathe) ? playback.customBreathe : visualLook.customBreathe,
      breatheLowerPct: hasExplicit(playback.breatheLowerPct) ? playback.breatheLowerPct : visualLook.breatheLowerPct,
      breatheUpperPct: hasExplicit(playback.breatheUpperPct) ? playback.breatheUpperPct : visualLook.breatheUpperPct,
      breatheCycleSeconds: hasExplicit(playback.breatheCycleSeconds) ? playback.breatheCycleSeconds : visualLook.breatheCycleSeconds,
      customDrift: hasExplicit(playback.customDrift) ? playback.customDrift : visualLook.customDrift,
    };
  });
}

function hasExplicit(value) {
  return value !== undefined && value !== null && value !== '';
}

function sanitizeId(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
