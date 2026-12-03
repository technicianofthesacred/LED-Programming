import { DEFAULT_CARD_PATTERN_BANK } from './cardRuntimeContract.js';
import { CARD_PATTERN_BANK } from './cardPatternBank.js';

export const CARD_PLAYLIST_LIMIT = 32;

// The card firmware's timed-playlist entry cap — distinct from CARD_PLAYLIST_LIMIT
// above, which bounds the dial's pattern-cycle list. F2 (the firmware lane
// building this same contract) adds `maxPlaylistEntries` to
// packages/lightweaver-contract/card-hardware.json; until that key exists on
// this base, 16 is hardcoded here and must be kept in step with it by hand.
export const CARD_PLAYLIST_ENTRY_LIMIT = 16;

export const DEFAULT_PLAYLIST_DWELL_SECONDS = 30;
export const MIN_PLAYLIST_DWELL_SECONDS = 1;
export const MAX_PLAYLIST_DWELL_SECONDS = 3600;

export const DEFAULT_PLAYLIST_FADE_MS = 1500;
export const MIN_PLAYLIST_FADE_MS = 0;
export const MAX_PLAYLIST_FADE_MS = 10000;

const PATTERN_BY_ID = new Map(CARD_PATTERN_BANK.map(pattern => [pattern.id, pattern]));

function clampDwellSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_PLAYLIST_DWELL_SECONDS;
  return Math.max(MIN_PLAYLIST_DWELL_SECONDS, Math.min(MAX_PLAYLIST_DWELL_SECONDS, Math.round(n)));
}

function clampFadeMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_PLAYLIST_FADE_MS;
  return Math.max(MIN_PLAYLIST_FADE_MS, Math.min(MAX_PLAYLIST_FADE_MS, Math.round(n)));
}

// The playlist-wide "played on the card" settings (fadeMs, enabled) live
// beside the per-entry array, not inside it — a bare array has nowhere to
// carry them that survives JSON round-tripping. They are stored at
// `standaloneController.controls.playlist` (see lw-playlist.jsx): `controls`
// is spread through untouched by defaultStandaloneController's overrides
// merge (projectModel.js), so an extra key there — unlike a bare top-level
// `standaloneController` field — round-trips through save/load without
// projectModel.js needing to know its shape.
export function normalizePlaylistTiming(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled === true,
    fadeMs: clampFadeMs(source.fadeMs),
  };
}

export function normalizeCardPlaylist(playlist = [], {
  savedLooks = [],
  sequenceAssets = [],
  fallbackPatternIds = [],
  allowEmpty = false,
  // The ids of the arrangements that exist. A comp entry names one; when this
  // is given, a comp whose arrangement is gone is dropped. Left out, comps are
  // kept as they are (callers that cannot see the arrangements).
  groupingIds = null,
} = {}) {
  const knownGroupingIds = Array.isArray(groupingIds) ? new Set(groupingIds) : null;
  const savedLookById = new Map((Array.isArray(savedLooks) ? savedLooks : [])
    .filter(Boolean)
    .map(look => [sanitizeId(look.id), look]));
  const sequenceAssetById = new Map((Array.isArray(sequenceAssets) ? sequenceAssets : [])
    .filter(asset => asset?.mediaRef?.sha256 === asset?.manifest?.lwseqSha256)
    .map(asset => [sanitizeId(asset.id), asset]));
  const input = Array.isArray(playlist) ? playlist : [];
  const normalized = [];
  const usedIds = new Set();

  const pushPattern = (item = {}, index = normalized.length) => {
    const patternId = sanitizeId(item.patternId || item.pattern || item.preset || item.id);
    const pattern = PATTERN_BY_ID.get(patternId);
    if (!pattern) return;
    const requestedId = sanitizeId(item.id || patternId);
    normalized.push({
      id: uniqueId(requestedId || patternId, usedIds),
      type: 'pattern',
      patternId,
      label: String(item.label || pattern.label || titleFromId(patternId)),
      enabled: item.enabled !== false,
      dwellSeconds: clampDwellSeconds(item.dwellSeconds),
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : index,
      ...groupingIdField(item.groupingId),
      ...tuningField(item.tuning),
    });
  };

  const pushCombo = (item = {}, index = normalized.length) => {
    const lookId = sanitizeId(item.lookId || item.comboId || item.id);
    const savedLook = savedLookById.get(lookId);
    if (!savedLook) return;
    const requestedId = sanitizeId(item.id || `combo-${lookId}`);
    const baseId = requestedId === lookId ? `combo-${lookId}` : requestedId;
    normalized.push({
      id: uniqueId(baseId, usedIds),
      type: 'combo',
      lookId,
      label: String(item.label || savedLook.label || titleFromId(lookId)),
      enabled: item.enabled !== false,
      dwellSeconds: clampDwellSeconds(item.dwellSeconds),
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : index,
      ...groupingIdField(item.groupingId),
      ...tuningField(item.tuning),
    });
  };

  const pushSequence = (item = {}, index = normalized.length) => {
    const sequenceAssetId = sanitizeId(item.sequenceAssetId || item.id);
    const asset = sequenceAssetById.get(sequenceAssetId);
    if (!asset) return;
    normalized.push({
      id: uniqueId(sanitizeId(item.id || sequenceAssetId), usedIds),
      type: 'sequence', sequenceAssetId,
      label: String(item.label || asset.label || titleFromId(sequenceAssetId)),
      enabled: item.enabled !== false,
      dwellSeconds: clampDwellSeconds(item.dwellSeconds),
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : index,
      ...groupingIdField(item.groupingId),
      ...tuningField(item.tuning),
    });
  };

  // A comp plays an arrangement, by reference: the entry holds only the id, so
  // a change to the arrangement is a change to the comp.
  const pushComp = (item = {}, index = normalized.length) => {
    const groupingId = item.groupingId;
    if (!isValidPlaylistGroupingId(groupingId)) return;
    if (knownGroupingIds && !knownGroupingIds.has(groupingId)) return;
    normalized.push({
      id: uniqueId(sanitizeId(item.id) || `comp-${sanitizeId(groupingId)}`, usedIds),
      type: 'comp',
      groupingId,
      label: String(item.label || titleFromId(sanitizeId(groupingId))),
      enabled: item.enabled !== false,
      dwellSeconds: clampDwellSeconds(item.dwellSeconds),
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : index,
      ...tuningField(item.tuning),
    });
  };

  input.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'comp') { pushComp(item, index); return; }
    if (item.type === 'sequence' || item.sequenceAssetId) { pushSequence(item, index); return; }
    if (item.type === 'combo' || item.lookId || item.comboId) {
      pushCombo(item, index);
      return;
    }
    pushPattern(item, index);
  });

  if (!normalized.length) {
    const fallbackIds = uniqueStrings(fallbackPatternIds).length
      ? uniqueStrings(fallbackPatternIds)
      : allowEmpty ? [] : DEFAULT_CARD_PATTERN_BANK.map(pattern => pattern.id);
    fallbackIds.forEach((patternId, index) => pushPattern({ patternId }, index));
  }

  return normalized;
}

export function playlistFromPatternCycleIds(patternCycleIds = [], {
  startupPatternId = '',
} = {}) {
  return normalizeCardPlaylist([], {
    fallbackPatternIds: [
      startupPatternId,
      ...(Array.isArray(patternCycleIds) ? patternCycleIds : []),
    ].filter(Boolean),
  });
}

export function isDefaultPatternCycle(ids = []) {
  const normalized = uniqueStrings(ids);
  const defaults = DEFAULT_CARD_PATTERN_BANK.map(pattern => pattern.id);
  return normalized.length === defaults.length && normalized.every((id, index) => id === defaults[index]);
}

export function isImplicitDefaultPatternPlaylist(playlist = []) {
  const input = Array.isArray(playlist) ? playlist : [];
  const defaults = DEFAULT_CARD_PATTERN_BANK.map(pattern => pattern.id);
  if (input.length !== defaults.length) return false;
  return input.every((item, index) => {
    const patternId = sanitizeId(item?.patternId || item?.pattern || item?.preset || item?.id);
    const createdAt = Number(item?.createdAt);
    const defaultCreatedAt = !Number.isFinite(createdAt) || createdAt === index;
    return patternId === defaults[index] &&
      (!item?.type || item.type === 'pattern') &&
      item?.enabled !== false &&
      defaultCreatedAt;
  });
}

export function deriveLegacyPatternCycleIds(playlist = []) {
  return uniqueStrings((Array.isArray(playlist) ? playlist : [])
    .filter(item => item?.type === 'pattern' && item.enabled !== false)
    .map(item => item.patternId));
}

export function derivePlaylistLookIds(playlist = []) {
  return uniqueStrings((Array.isArray(playlist) ? playlist : [])
    .filter(item => item?.enabled !== false)
    .map(item => item.id));
}

// The card-facing timed-playlist contract block:
//   { enabled, fadeMs, entries: [{ patternId, dwellSeconds }] }
// `entries[].patternId` is derived the same way derivePlaylistLookIds already
// derives the dial's patternCycleIds — each entry's own `id`, which is the
// installed look id a combo entry produces or the built-in pattern id a
// pattern entry names. Only enabled entries reach the card, in playlist
// order. Active timed playback refuses more than 16 entries; a disabled timed
// playlist may retain the manual bank of up to 32 installed looks.
export function buildCardPlaylistConfig(playlist = [], savedLooks = [], timing = {}, sequenceAssets = []) {
  const { enabled, fadeMs } = normalizePlaylistTiming(timing);
  const normalized = normalizeCardPlaylist(playlist, { savedLooks, sequenceAssets, allowEmpty: true });
  const activeCount = normalized.filter(item => item.enabled !== false).length;
  if (activeCount > CARD_PLAYLIST_LIMIT) throw new RangeError(`The card supports ${CARD_PLAYLIST_LIMIT} installed looks. Remove entries before installation.`);
  if (enabled && activeCount > CARD_PLAYLIST_ENTRY_LIMIT) throw new RangeError(`The timed playlist supports ${CARD_PLAYLIST_ENTRY_LIMIT} entries. Remove entries before installation.`);
  const entries = normalized
    .filter(item => item.enabled !== false)
    .map(item => ({
      patternId: item.id,
      dwellSeconds: clampDwellSeconds(item.dwellSeconds),
    }));
  return { enabled, fadeMs, entries };
}

export function playlistContainsPattern(playlist = [], patternId = '') {
  const id = sanitizeId(patternId);
  return (Array.isArray(playlist) ? playlist : [])
    .some(item => item?.type === 'pattern' && item.patternId === id);
}

export function playlistContainsCombo(playlist = [], lookId = '') {
  const id = sanitizeId(lookId);
  return (Array.isArray(playlist) ? playlist : [])
    .some(item => item?.type === 'combo' && item.lookId === id);
}

export function playlistContainsComp(playlist = [], groupingId = '') {
  return (Array.isArray(playlist) ? playlist : [])
    .some(item => item?.type === 'comp' && item.groupingId === groupingId);
}

export function playlistContainsSequence(playlist = [], assetId = '') {
  const id = sanitizeId(assetId);
  return (Array.isArray(playlist) ? playlist : [])
    .some(item => item?.type === 'sequence' && item.sequenceAssetId === id);
}

export function playlistLabels(playlist = [], limit = 3) {
  return (Array.isArray(playlist) ? playlist : [])
    .filter(item => item?.enabled !== false)
    .slice(0, limit)
    .map(item => item.label || item.patternId || item.lookId || item.id);
}

export function makePatternPlaylistItem(patternId = '', { groupingId } = {}) {
  const id = sanitizeId(patternId);
  const pattern = PATTERN_BY_ID.get(id);
  if (!pattern) return null;
  return {
    id,
    type: 'pattern',
    patternId: id,
    label: pattern.label || titleFromId(id),
    enabled: true,
    dwellSeconds: DEFAULT_PLAYLIST_DWELL_SECONDS,
    createdAt: Date.now(),
    ...groupingIdField(groupingId),
  };
}

export function makeComboPlaylistItem(savedLook = {}, { groupingId } = {}) {
  const lookId = sanitizeId(savedLook.id);
  if (!lookId) return null;
  return {
    id: `combo-${lookId}`,
    type: 'combo',
    lookId,
    label: savedLook.label || titleFromId(lookId),
    enabled: true,
    dwellSeconds: DEFAULT_PLAYLIST_DWELL_SECONDS,
    createdAt: Date.now(),
    ...groupingIdField(groupingId),
  };
}

// A playlist entry that plays one arrangement, live. `grouping` is the
// arrangement record ({ id, name }); null when its id cannot be an entry's.
export function makeCompPlaylistItem(grouping = {}) {
  const groupingId = grouping?.id;
  if (!isValidPlaylistGroupingId(groupingId)) return null;
  return {
    id: `comp-${sanitizeId(groupingId)}`,
    type: 'comp',
    groupingId,
    label: String(grouping.name || titleFromId(sanitizeId(groupingId))),
    enabled: true,
    dwellSeconds: DEFAULT_PLAYLIST_DWELL_SECONDS,
    createdAt: Date.now(),
  };
}

// The standalone controller with a comp for `grouping` added to (present) or
// taken out of (not present) its playlist. The untouched default patterns are
// not an authored playlist, so the first comp starts a new one. The dial cycle
// follows, as every playlist write does. Same object when nothing changes.
export function withCompInController(controller, grouping, present, { groupingIds = null } = {}) {
  const current = controller || {};
  const has = playlistContainsComp(current.playlist, grouping?.id);
  if (Boolean(present) === has) return controller;
  const base = isImplicitDefaultPatternPlaylist(current.playlist) ? [] : (Array.isArray(current.playlist) ? current.playlist : []);
  const item = present ? makeCompPlaylistItem(grouping) : null;
  if (present && !item) return controller;
  const next = normalizeCardPlaylist(
    present ? [...base, item] : base.filter(entry => !(entry?.type === 'comp' && entry.groupingId === grouping.id)),
    { allowEmpty: true, groupingIds, savedLooks: current.looks, sequenceAssets: current.sequenceAssets },
  );
  return {
    ...current,
    playlist: next,
    controls: {
      ...(current.controls || {}),
      encoder: { ...(current.controls?.encoder || {}), patternCycleIds: derivePlaylistLookIds(next) },
    },
  };
}

export function makeSequencePlaylistItem(asset = {}, { groupingId } = {}) {
  const sequenceAssetId = sanitizeId(asset.id);
  if (!sequenceAssetId || asset?.mediaRef?.sha256 !== asset?.manifest?.lwseqSha256) return null;
  return {
    id: sequenceAssetId, type: 'sequence', sequenceAssetId,
    label: asset.label || titleFromId(sequenceAssetId), enabled: true,
    dwellSeconds: DEFAULT_PLAYLIST_DWELL_SECONDS, createdAt: Date.now(),
    ...groupingIdField(groupingId),
  };
}

function uniqueStrings(values = []) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const id = sanitizeId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function uniqueId(base = 'playlist-item', usedIds) {
  const cleanBase = sanitizeId(base) || 'playlist-item';
  let candidate = cleanBase;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${cleanBase}-${suffix++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

// The arrangement an entry plays on. Absent unless the owner chose one, so a
// playlist that never used arrangements serialises exactly as it always did.
export const PLAYLIST_GROUPING_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export function isValidPlaylistGroupingId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 40 && PLAYLIST_GROUPING_ID_PATTERN.test(value);
}
function groupingIdField(value) {
  return isValidPlaylistGroupingId(value) ? { groupingId: value } : {};
}

// Per-entry tuning, applied on top of the look the entry plays. Absent unless
// the owner changed something, so an untuned playlist serialises exactly as it
// always did. `speed` multiplies the look's speed, `hueShift` (degrees) turns
// its colours, and `brightness` multiplies its brightness and can only lower it.
export const PLAYLIST_TUNING_LIMITS = Object.freeze({
  speedMin: 0.25, speedMax: 4, hueMin: -180, hueMax: 180, brightnessMin: 0.05, brightnessMax: 1,
});

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// Returns a complete { speed, hueShift, brightness }, or null when it changes
// nothing (so callers drop the field).
export function normalizePlaylistTuning(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const limits = PLAYLIST_TUNING_LIMITS;
  const speed = Math.round(clampNumber(raw.speed, limits.speedMin, limits.speedMax, 1) * 100) / 100;
  const hueShift = Math.round(clampNumber(raw.hueShift, limits.hueMin, limits.hueMax, 0));
  const brightness = Math.round(clampNumber(raw.brightness, limits.brightnessMin, limits.brightnessMax, 1) * 100) / 100;
  if (speed === 1 && hueShift === 0 && brightness === 1) return null;
  return { speed, hueShift, brightness };
}

function tuningField(value) {
  const tuning = normalizePlaylistTuning(value);
  return tuning ? { tuning } : {};
}

function sanitizeId(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function titleFromId(id = '') {
  return String(id || '')
    .split('-')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
