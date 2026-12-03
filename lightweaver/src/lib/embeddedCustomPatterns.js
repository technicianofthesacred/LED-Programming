// Custom patterns (written in Pattern Lab) are workspace assets that belong to
// one browser or account, not to a project. A project that uses one, opened
// signed out, from a file on another computer, or copied to another account,
// would point at a pattern id that is not there.
//
// So a saved project carries a copy of each custom pattern it actually uses,
// under one top-level field. Opening a project restores any that are missing.
//
//   - Only patterns the project references are embedded.
//   - The pattern already on this browser always wins. Nothing is overwritten,
//     whether the copy is identical or different.
//   - The field is not part of the card's project fingerprint: that hash is built
//     from strips, wiring, symmetry, groupings and the standalone controller only
//     (cardProjectResolver.cardProjectFingerprint), never from this field.
//   - The card's small offline backup does NOT carry it (layoutBackupFromProject
//     drops it), because that backup has a hard 768 KB budget on the card.
import { CUSTOM_PATTERNS_EVENT, WORKSPACE_ASSETS_EVENT, loadCustomPatterns, writeCustomPatterns } from './customPatterns.js';
import { isBuiltInPattern } from './patternRegistry.js';

export const EMBEDDED_CUSTOM_PATTERNS_FIELD = 'embeddedCustomPatterns';
export const EMBEDDED_CUSTOM_PATTERNS_VERSION = 1;
/** One pattern's source above this is left out rather than bloating every save. */
export const EMBEDDED_PATTERN_MAX_CODE_CHARS = 100_000;
export const EMBEDDED_PATTERNS_MAX = 64;

// Geometry and recordings hold no pattern ids, and serializeProject runs on
// every render, so the walk does not descend into them.
const SKIP_KEYS = new Set(['strips', 'layers', 'layerOrder', 'svgText', 'patchBoard', 'wiring', 'sequenceAssets', 'hidden', 'editCounts']);

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function addId(set, value) {
  if (typeof value === 'string' && value.trim()) set.add(value.trim());
}

/**
 * Every pattern id a project points at: any `patternId`, `activePatternId`,
 * `*PatternId` value, and any `patternIds` / `patternCycleIds` /
 * `fallbackPatternIds` list, wherever it sits (looks, playlist entries, zones,
 * per-section looks, arrangements, scenes). The embedded field itself is skipped.
 */
export function collectReferencedPatternIds(project) {
  const ids = new Set();
  const seen = new Set();
  const walk = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 40 || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (key === EMBEDDED_CUSTOM_PATTERNS_FIELD || SKIP_KEYS.has(key)) continue;
      if (/(^|[a-z])PatternId$|^patternId$/.test(key)) addId(ids, entry);
      else if (/^(patternIds|patternCycleIds|fallbackPatternIds)$/.test(key) && Array.isArray(entry)) {
        for (const item of entry) addId(ids, item);
      }
      if (entry && typeof entry === 'object') walk(entry, depth + 1);
    }
  };
  walk(project, 0);
  return ids;
}

// serializeProject runs many times per render, and reading the custom patterns
// means parsing stored JSON. Keep the parsed list until something changes it:
// a write in this window (CUSTOM_PATTERNS_EVENT) or in another one (storage).
let cachedPatterns = null;
let cachedAt = 0;
const CACHE_MAX_AGE_MS = 1000; // a quiet write (dispatch: false) is picked up within a second
let cacheListening = false;
function cachedLocalPatterns() {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return loadCustomPatterns();
  if (!cacheListening) {
    cacheListening = true;
    const drop = () => { cachedPatterns = null; };
    window.addEventListener(CUSTOM_PATTERNS_EVENT, drop);
    window.addEventListener(WORKSPACE_ASSETS_EVENT, drop);
    window.addEventListener('storage', drop);
  }
  const now = Date.now();
  if (!cachedPatterns || now - cachedAt > CACHE_MAX_AGE_MS) { cachedPatterns = loadCustomPatterns(); cachedAt = now; }
  return cachedPatterns;
}

/** The portable shape of one custom pattern, or null when it cannot be carried. */
export function embeddablePattern(pattern) {
  if (!isRecord(pattern)) return null;
  const id = typeof pattern.id === 'string' ? pattern.id.trim() : '';
  const name = typeof pattern.name === 'string' ? pattern.name.trim() : '';
  if (!id || !name || typeof pattern.code !== 'string') return null;
  if (pattern.code.length > EMBEDDED_PATTERN_MAX_CODE_CHARS) return null;
  const out = { id, name, code: pattern.code };
  if (typeof pattern.description === 'string') out.description = pattern.description;
  if (typeof pattern.preview === 'string') out.preview = pattern.preview;
  if (Array.isArray(pattern.palette) && pattern.palette.every(color => typeof color === 'string')) out.palette = [...pattern.palette];
  if (isRecord(pattern.params)) {
    try { out.params = JSON.parse(JSON.stringify(pattern.params)); } catch {}
  }
  return out;
}

/**
 * The embedded copies for a project: each referenced custom pattern this
 * browser holds, ordered by id. Pure with respect to `project`.
 */
export function collectUsedCustomPatterns(project, options = {}) {
  const used = collectReferencedPatternIds(project);
  if (!used.size) return [];
  const local = options.patterns ?? (options.storage ? loadCustomPatterns(options) : cachedLocalPatterns());
  const found = [];
  for (const pattern of local) {
    if (!pattern || !used.has(pattern.id) || isBuiltInPattern(pattern.id)) continue;
    const entry = embeddablePattern(pattern);
    if (entry) found.push(entry);
  }
  found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return found.slice(0, EMBEDDED_PATTERNS_MAX);
}

/**
 * A copy of the project with the embedded field set from this browser's custom
 * patterns. A project that uses none comes back with no field at all, so it
 * saves exactly as before.
 */
export function embedCustomPatterns(project, options = {}) {
  if (!isRecord(project)) return project;
  const { [EMBEDDED_CUSTOM_PATTERNS_FIELD]: _previous, ...rest } = project;
  const patterns = collectUsedCustomPatterns(rest, options);
  if (!patterns.length) return rest;
  return { ...rest, [EMBEDDED_CUSTOM_PATTERNS_FIELD]: { version: EMBEDDED_CUSTOM_PATTERNS_VERSION, patterns } };
}

/** Drop the field, for copies that must stay small (the card's offline backup). */
export function withoutEmbeddedCustomPatterns(project) {
  if (!isRecord(project) || !(EMBEDDED_CUSTOM_PATTERNS_FIELD in project)) return project;
  const { [EMBEDDED_CUSTOM_PATTERNS_FIELD]: _dropped, ...rest } = project;
  return rest;
}

function sanitizeEmbedded(entry) {
  const clean = embeddablePattern(entry);
  return clean ? { ...clean, custom: true } : null;
}

/**
 * Add the embedded patterns this browser does not already have. A pattern with
 * the same id is never touched, equal or not. Never throws.
 * Returns { restored: [ids], kept: [ids that already existed], skipped: n }.
 */
export function restoreEmbeddedCustomPatterns(embedded, options = {}) {
  const result = { restored: [], kept: [], skipped: 0 };
  try {
    const list = embedded?.version === EMBEDDED_CUSTOM_PATTERNS_VERSION && Array.isArray(embedded.patterns)
      ? embedded.patterns.slice(0, EMBEDDED_PATTERNS_MAX)
      : [];
    if (!list.length) return result;
    const existing = loadCustomPatterns(options);
    const have = new Set(existing.map(pattern => pattern?.id));
    const additions = [];
    for (const raw of list) {
      const pattern = sanitizeEmbedded(raw);
      if (!pattern || isBuiltInPattern(pattern.id)) { result.skipped += 1; continue; }
      if (have.has(pattern.id)) { result.kept.push(pattern.id); continue; }
      have.add(pattern.id);
      additions.push(pattern);
      result.restored.push(pattern.id);
    }
    if (additions.length) writeCustomPatterns([...existing, ...additions], options);
  } catch {
    result.restored = [];
  }
  return result;
}
