import { normalizeStoredNativeColorJourney } from './colorJourneyNative.js';
import { normalizeShapeNativeRecipe } from './shapePatternNative.js';
import { CARD_PATTERN_BANK, WARM_FADE_PATTERN_ID } from './cardPatternBank.js';
import { CARD_HARDWARE_CONTRACT, normalizeCardLedType } from './cardHardwareContract.js';
import { chainPixelOffsets, chainRowIds } from './patchBoard.js';
import { normalizeBreatheSettings } from './breatheEnvelope.js';
import {
  CARD_KALEIDOSCOPE_MAX_AGGREGATE_OFFSETS,
  CARD_KALEIDOSCOPE_MAX_MAPPINGS,
  CARD_KALEIDOSCOPE_MAX_SPANS_PER_MAPPING,
} from './cardKaleidoscope.js';
import { validateKaleidoscope } from './kaleidoscope.js';
import { sanitizeProjectId } from './projectIdentity.js';

export const CARD_RUNTIME_MODES = ['factory-flash', 'website-flash', 'sd-sequence', 'live-host'];
export const CARD_RUNTIME_MAX_ZONES = CARD_HARDWARE_CONTRACT.maxZones;
// Extra zone sets a look may name (capabilities.lookZoneSets). Pinned to the
// firmware's LW_MAX_ZONE_SETS; the hardware manifest does not carry it.
export const CARD_RUNTIME_MAX_ZONE_SETS = 3;
export const CARD_PROJECT_FINGERPRINT_MAX_LENGTH = 64;
export const CARD_PRODUCTION_JOB_ID_MAX_LENGTH = 96;
export const CARD_PRODUCTION_JOB_DIGEST_LENGTH = 64;
export const DEFAULT_PRODUCTION_MAX_MILLIAMPS = 1500;
export const MIN_PRODUCTION_MAX_MILLIAMPS = 100;
export const MAX_PRODUCTION_MAX_MILLIAMPS = 20000;
export const CARD_KALEIDOSCOPE_REFLECTION_POINTS_VERSION = 1;
// The timed-playlist entry cap the card firmware enforces. Kept as its own
// literal (not imported from cardPlaylist.js) because cardPlaylist.js already
// imports DEFAULT_CARD_PATTERN_BANK from THIS file — importing back would be
// circular. Must stay in step with cardPlaylist.js's CARD_PLAYLIST_ENTRY_LIMIT
// and, once it exists, packages/lightweaver-contract/card-hardware.json's
// `maxPlaylistEntries`.
export const CARD_PLAYLIST_CONFIG_ENTRY_LIMIT = 16;
const CARD_KALEIDOSCOPE_MAPPING_KEYS = ['id', 'zoneId', 'pixelCount', 'pointCount', 'startLed', 'offsets', 'spans'];
const CARD_KALEIDOSCOPE_SPAN_KEYS = ['start', 'count', 'sourceStart', 'sourceStep'];

export const CARD_HARDWARE_CAPABILITIES = Object.freeze({
  maxPixels: CARD_HARDWARE_CONTRACT.maxPixels,
  maxOutputs: CARD_HARDWARE_CONTRACT.maxOutputs,
  supportedOutputPins: CARD_HARDWARE_CONTRACT.outputPins,
  maxZones: CARD_HARDWARE_CONTRACT.maxZones,
  maxRangesPerZone: CARD_HARDWARE_CONTRACT.maxRangesPerZone,
  assertSupported(config = {}) {
    const led = config.led || config;
    const outputs = Array.isArray(led.outputs) ? led.outputs.filter(output => Number(output?.pixels ?? output?.pixelCount ?? 0) > 0) : [];
    const zones = Array.isArray(config.zones) ? config.zones : [];
    const outputPixels = outputs.reduce((sum, output) => sum + Number(output.pixels ?? output.pixelCount ?? 0), 0);
    const pixels = Number(led.pixels ?? (outputPixels || 44));
    if (!Number.isInteger(pixels) || pixels <= 0) throw new RangeError('LED pixel total must be a positive integer.');
    if (pixels > this.maxPixels) throw new RangeError(`Hardware supports at most ${this.maxPixels} pixels.`);
    if (outputs.length > this.maxOutputs) throw new RangeError(`Hardware supports at most ${this.maxOutputs} outputs.`);
    const ids = new Set();
    const pins = new Set();
    for (const output of outputs) {
      const id = String(output.id || '');
      const pin = Number(output.pin);
      if (!id || ids.has(id)) throw new RangeError('Output IDs must be present and unique.');
      if (!this.supportedOutputPins.includes(pin)) throw new RangeError(`Unsupported LED output pin: ${pin}.`);
      if (pins.has(pin)) throw new RangeError(`Output pins must be unique: ${pin}.`);
      ids.add(id);
      pins.add(pin);
    }
    const controls = config.controls || {};
    const controlPins = [
      ['encoder A', controls.encoder?.a],
      ['encoder B', controls.encoder?.b],
      ['encoder press', controls.encoder?.press],
      ['encoder alternate press', controls.encoder?.alternatePress],
      ['previous', controls.previous],
      ['next', controls.next],
      ['blackout', controls.blackout],
      ['analog brightness', controls.brightness],
      ['status LED', controls.statusLed],
    ];
    for (const [label, rawPin] of controlPins) {
      if (rawPin === undefined || rawPin === null || Number(rawPin) < 0) continue;
      const pin = Number(rawPin);
      if (!Number.isInteger(pin) || pin > 48) throw new RangeError(`${label} control pin must be a supported GPIO.`);
      if (pins.has(pin)) throw new RangeError(`${label} control GPIO ${pin} is already owned by an LED output or another control.`);
      pins.add(pin);
    }
    if (zones.length > this.maxZones) throw new RangeError(`Hardware supports at most ${this.maxZones} zones.`);
    for (const zone of zones) {
      if ((zone.ranges || []).length > this.maxRangesPerZone) {
        throw new RangeError(`Hardware supports at most ${this.maxRangesPerZone} ranges per zone.`);
      }
      for (const range of zone.ranges || []) {
        const start = Number(range?.start);
        const count = Number(range?.count);
        if (!Number.isInteger(start) || start < 0) throw new RangeError('Zone range start must be a non-negative integer.');
        if (!Number.isInteger(count) || count <= 0) throw new RangeError('Zone range count must be a positive integer.');
        if (start + count > pixels) throw new RangeError('Zone range must not exceed the configured pixel total.');
      }
    }
    return true;
  },
});

export function normalizeInclusiveRange(from, to) {
  const first = Number(from);
  const last = Number(to);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return { start: 0, count: 0, reversed: false };
  const a = Math.trunc(first);
  const b = Math.trunc(last);
  return { start: Math.min(a, b), count: Math.abs(b - a) + 1, reversed: a > b };
}

// Keep implicit programs compatible with the existing installed pattern bank.
export const DEFAULT_CARD_PATTERN_BANK = Object.freeze(CARD_PATTERN_BANK.filter(pattern => pattern.id !== WARM_FADE_PATTERN_ID && pattern.shape !== true));

export const DEFAULT_CARD_CONTROLS = Object.freeze({
  encoder: {
    a: 4,
    b: 5,
    press: 0,
    alternatePress: 6,
    rotateDirection: 'clockwise-brighter',
    brightnessStep: 18,
    patternCycleIds: DEFAULT_CARD_PATTERN_BANK.map(pattern => pattern.id),
  },
  previous: 7,
  next: 8,
  blackout: 9,
  brightness: -1,
  statusLed: 2,
});

export const DEFAULT_CARD_LED = Object.freeze({
  type: 'WS2812B',
  pixels: 44,
  outputs: [{ id: 'out1', name: 'Output 1', pin: 16, pixels: 44 }],
  colorOrder: 'RGB',
  brightnessLimit: 0.65,
  maxMilliamps: DEFAULT_PRODUCTION_MAX_MILLIAMPS,
  outputGammaEnabled: false,
  outputGammaValue: 2.2,
  calibration: Object.freeze({ red: 1, green: 1, blue: 1 }),
});

export function normalizeCardOutputSettings(led = {}) {
  const source = led && typeof led === 'object' ? led : {};
  const calibration = source.calibration && typeof source.calibration === 'object'
    ? source.calibration
    : {};
  return {
    outputGammaEnabled: source.outputGammaEnabled === true,
    outputGammaValue: clampOutputNumber(source.outputGammaValue, DEFAULT_CARD_LED.outputGammaValue, 1, 3),
    calibration: {
      red: clampOutputNumber(calibration.red, DEFAULT_CARD_LED.calibration.red, 0, 1),
      green: clampOutputNumber(calibration.green, DEFAULT_CARD_LED.calibration.green, 0, 1),
      blue: clampOutputNumber(calibration.blue, DEFAULT_CARD_LED.calibration.blue, 0, 1),
    },
  };
}

// The card-facing timed-playlist block: { enabled, fadeMs, entries }. Absent
// or disabled produces no `playlist` key at all on the config, so a card
// running firmware from before this contract (F2) ignores nothing new — the
// caller (buildCardRuntimeConfig/makeCardRuntimePackage) only ever supplies
// this already shaped by cardPlaylist.js's buildCardPlaylistConfig, but it is
// re-validated here the same way every other config field is, rather than
// trusted as pre-clean.
function normalizeCardPlaylistBlock(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.enabled !== true) return null;
  const fadeMs = clampInt(value.fadeMs, 1500, 0, 10000);
  const rawEntries = Array.isArray(value.entries) ? value.entries : [];
  const entries = rawEntries
    .slice(0, CARD_PLAYLIST_CONFIG_ENTRY_LIMIT)
    .map(entry => ({
      patternId: sanitizeId(entry?.patternId),
      dwellSeconds: clampInt(entry?.dwellSeconds, 30, 1, 3600),
    }))
    .filter(entry => entry.patternId);
  if (!entries.length) return null;
  return { enabled: true, fadeMs, entries };
}

export function normalizeCardRuntimeConfig(config = {}) {
  const mode = CARD_RUNTIME_MODES.includes(config.mode) ? config.mode : 'factory-flash';
  const controls = normalizeControls(config.controls);
  const requestedCycleIds = normalizePatternIds(controls.encoder.patternCycleIds);
  const led = normalizeLed(config.led);
  CARD_HARDWARE_CAPABILITIES.assertSupported({ ...config, led, controls });
  const totalPixels = led.pixels;
  const zones = normalizeZones(config.zones, totalPixels);
  assertMirrorTargets(zones, 'Live');
  const zoneSets = normalizeZoneSets(config.zoneSets, totalPixels);
  const kaleidoscopeMappings = normalizeCardKaleidoscopeMappings(
    config.kaleidoscopeMappings,
    totalPixels,
    zones,
  );
  const patterns = normalizePatterns(config.patterns);
  const looks = normalizeLooks(config.looks, patterns, totalPixels);
  if (zoneSets.length) {
    if (config.provisional === true || (Array.isArray(config.kaleidoscopeMappings) && config.kaleidoscopeMappings.length)) {
      throw new RangeError('Zone sets cannot be combined with Kaleidoscope reflection points or a provisional project.');
    }
  }
  assertLookZoneSets(looks, zoneSets);
  const shapeMap = normalizeShapeMapRef(config.shapeMap, totalPixels);
  const lookIds = looks.map(look => look.id);
  const patternIds = requestedCycleIds.length ? requestedCycleIds : lookIds;
  const projectIdentity = normalizeCardProjectIdentity(config);
  return {
    version: 1,
    mode,
    piece: {
      id: sanitizeId(config.piece?.id || config.projectId || config.projectName || 'lightweaver-piece'),
      name: String(config.piece?.name || config.projectName || 'Lightweaver Piece'),
    },
    ...projectIdentity,
    // Emitted ONLY as the literal boolean true, and only when the caller
    // explicitly set it (today: buildBenchConfig's bench sentinel). A real
    // project must never carry it — new firmware holds a provisional project's
    // internal renderer dark on an unattended boot, so a stray flag here would
    // make a finished piece boot black. Anything but `true` is dropped.
    ...(config.provisional === true ? { provisional: true } : {}),
    led,
    controls: normalizeControls({
      ...controls,
      encoder: {
        ...controls.encoder,
        patternCycleIds: patternIds.length ? patternIds : DEFAULT_CARD_CONTROLS.encoder.patternCycleIds,
      },
    }),
    patterns,
    looks,
    startupPatternId: sanitizeId(config.startupPatternId || config.startupLookId || patternIds[0] || DEFAULT_CARD_PATTERN_BANK[0].id),
    zones,
    // Emitted only when a playlist names more than one arrangement and the
    // card reports capabilities.lookZoneSets, so every other config is
    // byte-identical to before.
    ...(zoneSets.length ? { zoneSets } : {}),
    // Which LED position table shape looks read (uploaded to
    // /positions/<sha>.lwpos first). Emitted only beside a shape look, so every
    // other config is byte-identical to before.
    ...(shapeMap && looks.some(look => look.nativeRecipe?.kind === 'shape') ? { shapeMap } : {}),
    ...(Object.hasOwn(config, 'kaleidoscopeMappings') && kaleidoscopeMappings.length
      ? { kaleidoscopeMappings }
      : {}),
    syncZones: config.syncZones === undefined ? true : Boolean(config.syncZones),
    ...(() => {
      const playlist = normalizeCardPlaylistBlock(config.playlist);
      return playlist ? { playlist } : {};
    })(),
  };
}

export function normalizeCardKaleidoscopeMappings(value, totalPixels, knownZonesInput) {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return [];
  if (!Array.isArray(value)) throw new RangeError('Kaleidoscope mappings must be an array.');
  if (value.length > CARD_KALEIDOSCOPE_MAX_MAPPINGS) {
    throw new RangeError(`Kaleidoscope mappings support at most ${CARD_KALEIDOSCOPE_MAX_MAPPINGS} entries.`);
  }

  const globalPixelCount = exactInteger(totalPixels, 'Kaleidoscope totalPixels', 1);
  const knownZones = knownZonesInput === undefined
    ? null
    : new Map(knownZonesInput.map(zone => (
        typeof zone === 'string'
          ? [zone, null]
          : [zone?.id, Array.isArray(zone?.ranges) ? zone.ranges : []]
      )));
  const ids = new Set();
  const aggregateGlobalCoverage = new Set();
  let aggregateOffsets = 0;
  const normalized = value.map((entry, index) => {
    const label = `Kaleidoscope mapping entry ${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new RangeError(`${label} must be an object.`);
    }
    rejectUnsupportedKeys(entry, CARD_KALEIDOSCOPE_MAPPING_KEYS, label);
    const id = exactMappingId(entry.id, `${label} id`);
    if (ids.has(id)) throw new RangeError(`${label} id must be unique.`);
    ids.add(id);
    const zoneId = exactMappingId(entry.zoneId, `${label} zoneId`);
    if (knownZones && !knownZones.has(zoneId)) {
      throw new RangeError(`${label} zoneId must name a known runtime zone.`);
    }
    const zoneRanges = knownZones?.get(zoneId) ?? null;
    const pixelCount = exactInteger(entry.pixelCount, `${label} pixelCount`, 2, globalPixelCount);
    const pointCount = exactInteger(entry.pointCount, `${label} pointCount`, 2, pixelCount);
    const startLed = exactInteger(entry.startLed, `${label} startLed`, 0, pixelCount - 1);
    if (!Array.isArray(entry.offsets) || entry.offsets.length !== pointCount) {
      throw new RangeError(`${label} offsets must contain exactly pointCount entries.`);
    }
    const offsets = entry.offsets.map((offset, offsetIndex) => exactInteger(
      offset,
      `${label} offsets[${offsetIndex}]`,
      -(pixelCount - 1),
      pixelCount - 1,
    ));
    aggregateOffsets += offsets.length;

    const reflectionValidation = validateKaleidoscope({
      enabled: true,
      pointCount,
      startLed,
      offsets,
    }, pixelCount);
    if (!reflectionValidation.ok) {
      throw new RangeError(`${label} offsets are invalid: ${reflectionValidation.errors[0]?.message || 'invalid reflection points'}`);
    }

    if (!Array.isArray(entry.spans) || entry.spans.length === 0) {
      throw new RangeError(`${label} spans must be a non-empty array.`);
    }
    if (entry.spans.length > CARD_KALEIDOSCOPE_MAX_SPANS_PER_MAPPING) {
      throw new RangeError(`${label} spans support at most ${CARD_KALEIDOSCOPE_MAX_SPANS_PER_MAPPING} entries.`);
    }
    const sourceCoverage = Array(pixelCount).fill(0);
    const globalCoverage = new Set();
    const spans = entry.spans.map((span, spanIndex) => {
      const spanLabel = `${label} spans[${spanIndex}]`;
      if (!span || typeof span !== 'object' || Array.isArray(span)) {
        throw new RangeError(`${spanLabel} must be an object.`);
      }
      rejectUnsupportedKeys(span, CARD_KALEIDOSCOPE_SPAN_KEYS, spanLabel);
      const start = exactInteger(span.start, `${spanLabel} start`, 0, globalPixelCount - 1);
      const count = exactInteger(span.count, `${spanLabel} count`, 1, globalPixelCount);
      if (start + count > globalPixelCount) {
        throw new RangeError(`${spanLabel} exceeds the global pixel bounds.`);
      }
      const sourceStart = exactInteger(span.sourceStart, `${spanLabel} sourceStart`, 0, pixelCount - 1);
      const sourceStep = exactInteger(span.sourceStep, `${spanLabel} sourceStep`, -1, 1);
      if (sourceStep !== -1 && sourceStep !== 1) {
        throw new RangeError(`${spanLabel} sourceStep must equal 1 or -1.`);
      }
      const sourceEnd = sourceStart + ((count - 1) * sourceStep);
      if (sourceEnd < 0 || sourceEnd >= pixelCount) {
        throw new RangeError(`${spanLabel} exceeds the source pixel bounds.`);
      }
      for (let offset = 0; offset < count; offset += 1) {
        const sourceLed = sourceStart + (offset * sourceStep);
        sourceCoverage[sourceLed] += 1;
        const globalLed = start + offset;
        if (globalCoverage.has(globalLed)) {
          throw new RangeError(`${label} spans overlap in global pixel coverage.`);
        }
        if (aggregateGlobalCoverage.has(globalLed)) {
          throw new RangeError(`${label} spans overlap global pixels from another mapping.`);
        }
        if (zoneRanges && !zoneRanges.some(range => (
          globalLed >= range.start && globalLed < range.start + range.count
        ))) {
          throw new RangeError(`${spanLabel} is outside the declared zone ranges.`);
        }
        globalCoverage.add(globalLed);
        aggregateGlobalCoverage.add(globalLed);
      }
      return { start, count, sourceStart, sourceStep };
    });
    if (sourceCoverage.some(count => count !== 1)) {
      throw new RangeError(`${label} spans must provide exact source coverage.`);
    }

    return { id, zoneId, pixelCount, pointCount, startLed, offsets, spans };
  });

  if (aggregateOffsets > CARD_KALEIDOSCOPE_MAX_AGGREGATE_OFFSETS) {
    throw new RangeError(
      `Kaleidoscope mappings exceed the aggregate ${CARD_KALEIDOSCOPE_MAX_AGGREGATE_OFFSETS}-offset limit.`,
    );
  }
  return normalized;
}

function exactInteger(value, label, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer from ${min} through ${max}.`);
  }
  return value;
}

function exactMappingId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw new RangeError(`${label} must be a non-empty string of at most 128 characters.`);
  }
  return value;
}

function rejectUnsupportedKeys(value, allowed, label) {
  const unsupported = Object.keys(value).find(key => !allowed.includes(key));
  if (unsupported) throw new RangeError(`${label} field ${unsupported} is unsupported.`);
}

// Translate a designer-side PatchBoard (or raw zone list) into the firmware's
// zone wire format. Each patch becomes one zone with one pixel range.
// PatchBoard input shape: { patches: [{ id, name, source: { type: 'strip', stripId, startLed, endLed }, playback, output }] }
// Raw zones input shape: [{ id, label, patternId, brightness, ..., ranges: [{ start, count }] }]
export function patchBoardToZones(patchBoard, strips = []) {
  if (!patchBoard || !Array.isArray(patchBoard.patches)) return [];
  const offsets = chainPixelOffsets(patchBoard, strips);
  const patchesById = new Map(patchBoard.patches.map(p => [p.id, p]));
  const zones = [];
  for (const rowId of chainRowIds(patchBoard)) {
    const p = patchesById.get(rowId);
    if (!p || p.source?.type !== 'strip' || p.output?.mode === 'off') continue;
    const start = offsets.get(p.id) || 0;
    const range = normalizeInclusiveRange(p.source.startLed, p.source.endLed);
    const playback = p.playback || {};
    zones.push({
      id: sanitizeId(p.id || `zone-${start}`),
      label: String(p.name || p.id || 'Zone'),
      patternId: sanitizeId(playback.patternId || ''),
      brightness: clampUnit(playback.brightness ?? 1.0),
      speed: Number.isFinite(playback.speed) ? playback.speed : 1.0,
      hueShift: Number.isFinite(playback.hueShift) ? playback.hueShift : 0,
      customHue: clampInt(playback.customHue, 32, 0, 255),
      customSaturation: clampInt(playback.customSaturation, 230, 0, 255),
      customBreathe: Boolean(playback.customBreathe),
      ...normalizeBreatheSettings(playback),
      customDrift: Boolean(playback.customDrift),
      reversed: range.reversed,
      ranges: [{ start, count: range.count }],
    });
  }
  return zones;
}

function normalizeZones(zones, totalPixels) {
  if (!Array.isArray(zones) || zones.length === 0) return [];
  return zones
    .slice(0, CARD_RUNTIME_MAX_ZONES)
    .map((z, i) => ({
      id: sanitizeId(z.id || `zone-${i + 1}`),
      label: String(z.label || z.id || `Zone ${i + 1}`),
      patternId: sanitizeId(z.patternId || 'aurora'),
      brightness: clampUnit(z.brightness ?? 1.0),
      speed: clampSpeed(z.speed),
      hueShift: clampInt(z.hueShift, 0, -128, 128),
      customHue: clampInt(z.customHue, 32, 0, 255),
      customSaturation: clampInt(z.customSaturation, 230, 0, 255),
      customBreathe: Boolean(z.customBreathe),
      ...normalizeBreatheSettings(z),
      customDrift: Boolean(z.customDrift),
      // `continuous`: the zone's ranges are ONE pattern run in range order.
      // `mirrorOf`/`mirrorFlip`: after rendering, copy the source zone's
      // logical pixels, stretched, reversed when flipped. Both are emitted
      // only when set so a config without sides is byte-identical to before.
      ...(z.continuous === true ? { continuous: true } : {}),
      // `sourceOnly`: a layer arrangement's mirror source line. The card draws
      // nothing for it; a mirror reads its pixels (other zones draw them).
      ...(z.sourceOnly === true ? { sourceOnly: true } : {}),
      ...mirrorFields(z),
      ranges: Array.isArray(z.ranges) && z.ranges.length
        ? z.ranges.slice(0, CARD_HARDWARE_CONTRACT.maxRangesPerZone).map(r => ({
            start: clampInt(r.start, 0, 0, Math.max(0, totalPixels - 1)),
            count: clampInt(r.count, 0, 0, totalPixels),
          })).filter(r => r.count > 0)
        : [{ start: 0, count: totalPixels }],
    }))
    .filter(z => z.ranges.length > 0);
}

// A set zone is geometry and mirrors only: a look supplies the appearance.
function normalizeZoneSets(zoneSets, totalPixels) {
  if (zoneSets === undefined || zoneSets === null) return [];
  if (!Array.isArray(zoneSets)) throw new RangeError('Zone sets must be an array.');
  if (zoneSets.length > CARD_RUNTIME_MAX_ZONE_SETS) {
    throw new RangeError(`Hardware supports at most ${CARD_RUNTIME_MAX_ZONE_SETS} zone sets.`);
  }
  return zoneSets.map((set, index) => {
    const where = `Zone set ${index + 1}`;
    if (!Array.isArray(set) || set.length === 0) throw new RangeError(`${where} must list at least one zone.`);
    if (set.length > CARD_RUNTIME_MAX_ZONES) throw new RangeError(`${where} holds at most ${CARD_RUNTIME_MAX_ZONES} zones.`);
    const ids = new Set();
    const normalized = set.map((zone, zoneIndex) => {
      const id = sanitizeId(zone?.id || `zone-${zoneIndex + 1}`);
      if (ids.has(id)) throw new RangeError(`${where} zone ids must be unique.`);
      ids.add(id);
      const rawRanges = Array.isArray(zone?.ranges) ? zone.ranges : [];
      if (rawRanges.length < 1 || rawRanges.length > CARD_HARDWARE_CONTRACT.maxRangesPerZone) {
        throw new RangeError(`${where} zone ${id} needs 1 to ${CARD_HARDWARE_CONTRACT.maxRangesPerZone} ranges.`);
      }
      const ranges = rawRanges.map(range => {
        const start = Number(range?.start);
        const count = Number(range?.count);
        if (!Number.isInteger(start) || start < 0 || !Number.isInteger(count) || count < 1 || start + count > totalPixels) {
          throw new RangeError(`${where} zone ${id} has a range outside the configured pixels.`);
        }
        return { start, count };
      });
      return {
        id,
        label: String(zone?.label || id),
        ...(zone?.continuous === true ? { continuous: true } : {}),
        ...(zone?.sourceOnly === true ? { sourceOnly: true } : {}),
        ...mirrorFields(zone),
        ranges,
      };
    });
    assertMirrorTargets(normalized, where);
    return normalized;
  });
}

// A look on a set names it (1..N), lists only zones of that set, and never
// mirrors: the set holds the mirrors.
function assertLookZoneSets(looks, zoneSets) {
  for (const look of looks) {
    if (look.zoneSet === undefined) continue;
    const k = look.zoneSet;
    if (!Number.isInteger(k) || k < 1 || k > zoneSets.length) {
      throw new RangeError(`Look ${look.id} plays on zone set ${look.zoneSet}, which this project does not have.`);
    }
    const ids = new Set(zoneSets[k - 1].map(zone => zone.id));
    for (const zone of look.zones || []) {
      if (zone.mirrorOf) throw new RangeError(`Look ${look.id} zone ${zone.id} mirrors, but a look on a zone set takes its mirrors from the set.`);
      if (!ids.has(zone.id)) throw new RangeError(`Look ${look.id} zone ${zone.id} is not in zone set ${k}.`);
    }
  }
}

function clampSpeed(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1.0;
  return Math.max(0.05, Math.min(3.0, n));
}

export function buildCardRuntimeConfig({
  projectId = '',
  projectName = 'Lightweaver Piece',
  projectRevision,
  projectFingerprint,
  productionJobId,
  productionJobDigest,
  provisional,
  mode = 'factory-flash',
  led = {},
  controls = {},
  patterns = DEFAULT_CARD_PATTERN_BANK,
  looks = [],
  startupPatternId = '',
  zones,
  zoneSets,
  shapeMap,
  kaleidoscopeMappings,
  syncZones,
  playlist,
} = {}) {
  return normalizeCardRuntimeConfig({
    projectId,
    mode,
    projectName,
    projectRevision,
    projectFingerprint,
    productionJobId,
    productionJobDigest,
    provisional,
    led,
    controls,
    patterns,
    looks,
    startupPatternId,
    zones,
    zoneSets,
    shapeMap,
    kaleidoscopeMappings,
    syncZones,
    playlist,
  });
}

export function normalizeCardProjectIdentity(config = {}) {
  const revisionProvided = config.projectRevision !== undefined && config.projectRevision !== null && config.projectRevision !== '';
  const fingerprint = String(config.projectFingerprint || '').trim();
  let projectRevision = 0;
  if (revisionProvided) {
    const revision = Number(config.projectRevision);
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > 0xffffffff) {
      throw new RangeError('Project revision must be a non-negative integer no greater than 4294967295.');
    }
    projectRevision = revision;
  }
  if ((revisionProvided || fingerprint) && !/^[a-f0-9]{16,64}$/.test(fingerprint)) {
    throw new RangeError('Project fingerprint must be 16 to 64 lowercase hex characters.');
  }
  if (fingerprint && !revisionProvided) {
    throw new RangeError('Project fingerprint requires a project revision.');
  }

  const productionJobId = String(config.productionJobId || '').trim();
  if (productionJobId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(productionJobId)) {
    throw new RangeError('Production job id must use 1 to 96 safe characters.');
  }
  const productionJobDigest = String(config.productionJobDigest || '').trim();
  if (productionJobDigest && !/^[a-f0-9]{64}$/.test(productionJobDigest)) {
    throw new RangeError('Production job digest must be 64 lowercase hex characters.');
  }
  if (Boolean(productionJobId) !== Boolean(productionJobDigest)) {
    throw new RangeError('Production job id and digest must be provided together.');
  }

  return {
    ...(revisionProvided ? { projectRevision, projectFingerprint: fingerprint } : {}),
    ...(productionJobId ? { productionJobId } : {}),
    ...(productionJobDigest ? { productionJobDigest } : {}),
  };
}

export function makeCardRuntimePackage(options = {}) {
  return {
    app: 'Lightweaver',
    format: 'lightweaver-card-runtime-package',
    version: 1,
    config: buildCardRuntimeConfig(options),
  };
}

function normalizeLed(led = {}) {
  const requestedPixels = clampInt(led.pixels, DEFAULT_CARD_LED.pixels, 1, CARD_HARDWARE_CAPABILITIES.maxPixels);
  const configuredOutputs = Array.isArray(led.outputs)
    ? led.outputs.filter(output => Number(output?.pixels || output?.pixelCount || 0) > 0)
    : [];
  const outputs = configuredOutputs.length
    ? configuredOutputs
    : [{ ...DEFAULT_CARD_LED.outputs[0], pixels: requestedPixels }];
  if (outputs.length > CARD_HARDWARE_CONTRACT.maxOutputs) {
    throw new RangeError(`Hardware supports at most ${CARD_HARDWARE_CONTRACT.maxOutputs} outputs.`);
  }
  const normalizedOutputs = outputs.map((output, index) => ({
    id: sanitizeId(output.id || `out${index + 1}`),
    name: String(output.name || `Output ${index + 1}`),
    pin: clampInt(output.pin, CARD_HARDWARE_CONTRACT.outputPins[index] || CARD_HARDWARE_CONTRACT.outputPins[0], 0, 48),
    pixels: clampInt(output.pixels ?? output.pixelCount, requestedPixels, 1, CARD_HARDWARE_CAPABILITIES.maxPixels),
    direction: ['reverse', 'mixed'].includes(output.direction) ? output.direction : 'forward',
    segments: Array.isArray(output.segments) && output.segments.length
      ? output.segments.map((segment, segmentIndex) => ({
          id: sanitizeId(segment.id || `${output.id || `out${index + 1}`}-segment-${segmentIndex + 1}`),
          count: clampInt(segment.count, 1, 1, CARD_HARDWARE_CAPABILITIES.maxPixels),
          direction: segment.direction === 'reverse' ? 'reverse' : 'forward',
        }))
      : [{ id: `${sanitizeId(output.id || `out${index + 1}`)}-full`, count: clampInt(output.pixels ?? output.pixelCount, requestedPixels, 1, CARD_HARDWARE_CAPABILITIES.maxPixels), direction: output.direction === 'reverse' ? 'reverse' : 'forward' }],
  }));
  const pixels = clampInt(
    led.pixels,
    normalizedOutputs.reduce((sum, output) => sum + output.pixels, 0),
    1,
    CARD_HARDWARE_CAPABILITIES.maxPixels,
  );
  return {
    // Anything the firmware validator would reject collapses to the safe
    // default instead of travelling to /api/config and failing the install.
    type: normalizeCardLedType(led.type, DEFAULT_CARD_LED.type),
    pixels,
    outputs: normalizedOutputs,
    colorOrder: normalizeColorOrder(led.colorOrder),
    brightnessLimit: clampUnit(led.brightnessLimit ?? DEFAULT_CARD_LED.brightnessLimit),
    maxMilliamps: clampInt(led.maxMilliamps, DEFAULT_CARD_LED.maxMilliamps, MIN_PRODUCTION_MAX_MILLIAMPS, MAX_PRODUCTION_MAX_MILLIAMPS),
    ...normalizeCardOutputSettings(led),
  };
}

function normalizeControls(controls = {}) {
  const encoder = controls.encoder || {};
  const alias = (canonical, ...aliases) => canonical !== undefined
    ? canonical
    : aliases.find(value => value !== undefined);
  const encoderPress = clampInt(alias(encoder.press, encoder.pressPin, encoder.pinPress), DEFAULT_CARD_CONTROLS.encoder.press, 0, 48);
  const encoderAlternatePress = clampInt(alias(encoder.alternatePress, encoder.alternatePressPin, encoder.pinAlternatePress), DEFAULT_CARD_CONTROLS.encoder.alternatePress, -1, 48);
  return {
    encoder: {
      a: clampInt(alias(encoder.a, encoder.pinA), DEFAULT_CARD_CONTROLS.encoder.a, 0, 48),
      b: clampInt(alias(encoder.b, encoder.pinB), DEFAULT_CARD_CONTROLS.encoder.b, 0, 48),
      press: encoderPress,
      alternatePress: encoderAlternatePress === encoderPress ? -1 : encoderAlternatePress,
      rotateDirection: encoder.rotateDirection === 'clockwise-dimmer'
        ? 'clockwise-dimmer'
        : 'clockwise-brighter',
      brightnessStep: clampInt(encoder.brightnessStep, DEFAULT_CARD_CONTROLS.encoder.brightnessStep, 1, 64),
      patternCycleIds: normalizePatternIds(encoder.patternCycleIds).length
        ? normalizePatternIds(encoder.patternCycleIds)
        : DEFAULT_CARD_CONTROLS.encoder.patternCycleIds,
    },
    previous: clampInt(alias(controls.previous, controls.previousPin, controls.pinPrevious), DEFAULT_CARD_CONTROLS.previous, -1, 48),
    next: clampInt(alias(controls.next, controls.nextPin, controls.pinNext), DEFAULT_CARD_CONTROLS.next, -1, 48),
    blackout: clampInt(alias(controls.blackout, controls.blackoutPin, controls.pinBlackout), DEFAULT_CARD_CONTROLS.blackout, -1, 48),
    brightness: clampInt(alias(controls.brightness, controls.brightnessPin, controls.pinBrightness), DEFAULT_CARD_CONTROLS.brightness, -1, 48),
    statusLed: clampInt(alias(controls.statusLed, controls.statusLedPin, controls.pinStatusLed), DEFAULT_CARD_CONTROLS.statusLed, -1, 48),
  };
}

function normalizePatterns(patterns = DEFAULT_CARD_PATTERN_BANK) {
  const input = Array.isArray(patterns) && patterns.length ? patterns : DEFAULT_CARD_PATTERN_BANK;
  return input.map((pattern, index) => {
    const id = sanitizeId(pattern.id || `pattern-${index + 1}`);
    return {
      id,
      label: String(pattern.label || titleFromId(id)),
      mode: pattern.mode === 'preset' ? 'preset' : 'procedural',
      ...(pattern.preset ? { preset: sanitizeId(pattern.preset) } : {}),
    };
  });
}

function normalizePatternIds(ids = []) {
  return [...new Set((Array.isArray(ids) ? ids : [])
    .map(id => sanitizeId(id))
    .filter(Boolean))];
}

function normalizeLooks(looks = [], patterns = normalizePatterns(DEFAULT_CARD_PATTERN_BANK), totalPixels = DEFAULT_CARD_LED.pixels) {
  const input = Array.isArray(looks) && looks.length ? looks : patterns;
  return input.slice(0, 32).map((look, index) => {
    const preset = sanitizeId(look.preset || look.patternId || look.id || `look-${index + 1}`);
    const id = sanitizeId(look.id || preset || `look-${index + 1}`);
    const zones = normalizeLookZones(look.zones);
    const pattern = DEFAULT_CARD_PATTERN_BANK.find(item => item.id === preset);
    const requestedMode = String(look.mode || '').trim().toLowerCase();
    const mode = zones.length
      ? 'combo'
      : requestedMode === 'sequence'
        ? 'sequence'
        : requestedMode === 'preset' || pattern?.mode === 'preset'
          ? 'preset'
          : 'procedural';
    const normalized = {
      id,
      label: String(look.label || pattern?.label || titleFromId(id)),
      mode,
      preset,
      fps: clampInt(look.fps, 24, 1, 120),
      loop: look.loop ?? true,
      fadeOutMs: clampInt(look.fadeOutMs, 320, 0, 8000),
      fadeInMs: clampInt(look.fadeInMs, 420, 0, 8000),
      brightness: clampUnit(look.brightness ?? 0.65),
    };
    if (Object.hasOwn(look, 'nativeRecipe')) {
      normalized.nativeRecipe = look.nativeRecipe?.kind === 'shape'
        ? normalizeShapeNativeRecipe(look.nativeRecipe)
        : normalizeNativeColorJourney(look.nativeRecipe, totalPixels);
    }
    if (mode === 'sequence') {
      normalized.file = String(look.file || `/sequences/${String(index + 1).padStart(3, '0')}-${id}.lwseq`);
      if (!/^\/sequences\/[a-f0-9]{64}\.lwseq$/.test(normalized.file)
        || !Number.isSafeInteger(look.bytes) || look.bytes < 64 || look.bytes > 16 * 1024 * 1024
        || !/^[a-f0-9]{64}$/.test(String(look.sha256 || ''))
        || normalized.file !== `/sequences/${look.sha256}.lwseq`) {
        throw new RangeError('Recorded sequence requires an immutable SHA-256 file, byte length, and hash.');
      }
      normalized.bytes = look.bytes;
      normalized.sha256 = look.sha256;
    }
    if (zones.length) {
      assertMirrorTargets(zones, `Look ${id}`);
      normalized.zones = zones;
    }
    // `zoneSet`: the set of zones this look plays on (absent or 0 = the live
    // zones, k = zoneSets[k - 1]). Checked against the sets in assertLookZoneSets.
    if (look.zoneSet !== undefined && look.zoneSet !== null && Number(look.zoneSet) !== 0) {
      normalized.zoneSet = Number(look.zoneSet);
    }
    return normalized;
  });
}

// {sha, n}: the position table must hold exactly one entry per light, or the
// card treats the map as missing.
function normalizeShapeMapRef(value, totalPixels) {
  if (value === undefined || value === null) return null;
  const sha = String(value.sha || '');
  const n = Number(value.n);
  if (!/^[a-f0-9]{64}$/.test(sha) || !Number.isInteger(n) || n < 1 || n > 16384 || n !== totalPixels) {
    throw new RangeError('shapeMap must be { sha: 64 hex, n: the number of lights }.');
  }
  return { sha, n };
}

function normalizeNativeColorJourney(value, totalPixels) {
  const native = normalizeStoredNativeColorJourney(value, totalPixels);
  const journey = native.journey;
  return { version: 1, kind: 'color-journey', id: native.id, journey: {
    version: journey.version,
    stops: journey.stops.map(stop => ({ color: stop.color, holdMs: stop.holdMs, fadeMs: stop.fadeMs })),
    easing: journey.easing, loop: journey.loop, restart: 'restart',
    motionSpeedMs: journey.motionSpeedMs, depth: journey.depth,
    ...(journey.version === 1
      ? { phase16: journey.phase16 }
      : {
          ...(journey.version === 3 ? { maxPhaseErrorTicks: journey.maxPhaseErrorTicks } : {}),
          phases: journey.phases,
        }),
  } };
}

function normalizeLookZones(zones = []) {
  if (!Array.isArray(zones) || !zones.length) return [];
  return zones.slice(0, CARD_RUNTIME_MAX_ZONES).map((zone, index) => ({
    id: sanitizeId(zone.id || `zone-${index + 1}`),
    label: String(zone.label || zone.id || `Zone ${index + 1}`),
    patternId: sanitizeId(zone.patternId || 'aurora'),
    brightness: clampUnit(zone.brightness ?? 1.0),
    speed: clampSpeed(zone.speed),
    hueShift: clampInt(zone.hueShift, 0, -128, 128),
    customHue: clampInt(zone.customHue, 32, 0, 255),
    customSaturation: clampInt(zone.customSaturation, 230, 0, 255),
    customBreathe: Boolean(zone.customBreathe),
    ...normalizeBreatheSettings(zone),
    customDrift: Boolean(zone.customDrift),
    ...mirrorFields(zone),
  })).filter(zone => zone.id && zone.patternId);
}

function mirrorFields(zone) {
  const source = sanitizeId(zone?.mirrorOf || '');
  return source ? { mirrorOf: source, mirrorFlip: zone.mirrorFlip === true } : {};
}

// A zone that copies another must name a sibling that renders for itself.
function assertMirrorTargets(zones, where) {
  const byId = new Map(zones.map(zone => [zone.id, zone]));
  for (const zone of zones) {
    if (!zone.mirrorOf) continue;
    const source = byId.get(zone.mirrorOf);
    if (zone.sourceOnly === true) {
      throw new RangeError(`${where} zone ${zone.id} is a source-only line and cannot mirror.`);
    }
    if (!source || source === zone || source.mirrorOf) {
      throw new RangeError(`${where} zone ${zone.id} mirrors ${zone.mirrorOf}, which is not a zone that plays its own pattern.`);
    }
  }
}

// True when a card config needs firmware that understands sides: any zone that
// plays as one continuous run, or any zone (live or in a look) that mirrors
// another. Accepts a config or a runtime package.
export function runtimeConfigUsesSymmetry(configOrPackage = {}) {
  const config = configOrPackage?.config && typeof configOrPackage.config === 'object'
    ? configOrPackage.config
    : configOrPackage;
  const uses = zone => zone?.continuous === true || Boolean(zone?.mirrorOf);
  return (Array.isArray(config?.zones) && config.zones.some(uses))
    || (Array.isArray(config?.looks) && config.looks.some(look => Array.isArray(look?.zones) && look.zones.some(uses)));
}

// True when a card config needs firmware that understands layer arrangements:
// any live zone marked sourceOnly (older cards would draw it over the layers).
export function runtimeConfigUsesArrangementLines(configOrPackage = {}) {
  const config = configOrPackage?.config && typeof configOrPackage.config === 'object'
    ? configOrPackage.config
    : configOrPackage;
  return Array.isArray(config?.zones) && config.zones.some(zone => zone?.sourceOnly === true);
}

// True when a card config needs firmware that lets a look name its own set of
// zones: a `zoneSets` block, or any look with `zoneSet` >= 1.
export function runtimeConfigUsesZoneSets(configOrPackage = {}) {
  const config = configOrPackage?.config && typeof configOrPackage.config === 'object'
    ? configOrPackage.config
    : configOrPackage;
  return (Array.isArray(config?.zoneSets) && config.zoneSets.length > 0)
    || (Array.isArray(config?.looks) && config.looks.some(look => Number(look?.zoneSet) >= 1));
}

export function runtimeConfigUsesWarmFade(configOrPackage = {}) {
  const config = configOrPackage?.config || configOrPackage || {};
  const looks = config.looks?.length ? config.looks : config.patterns || [];
  const zoneUsesWarmFade = zone => zone?.patternId === WARM_FADE_PATTERN_ID;
  return (config.zones || []).some(zoneUsesWarmFade)
    || looks.some(look => (
      (look.preset || look.patternId || look.id) === WARM_FADE_PATTERN_ID
      || (look.zones || []).some(zoneUsesWarmFade)
    ))
    || (config.startupPatternId === WARM_FADE_PATTERN_ID && !looks.some(look => look.id === WARM_FADE_PATTERN_ID));
}

function normalizeColorOrder(value = 'RGB') {
  const upper = String(value || '').trim().toUpperCase();
  return ['RGB', 'GRB', 'BRG', 'BGR', 'RBG', 'GBR'].includes(upper) ? upper : 'RGB';
}

function clampUnit(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_CARD_LED.brightnessLimit;
  return Math.max(0, Math.min(1, number));
}

function clampOutputNumber(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

// Single definition, shared with every Studio-side comparison that has to cross
// this same sanitizing boundary (see projectIdentity.js).
function sanitizeId(value = '') {
  return sanitizeProjectId(value);
}

function titleFromId(id = '') {
  return String(id || '')
    .split('-')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
