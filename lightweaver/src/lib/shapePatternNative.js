/**
 * shapePatternNative.js — the card form of a shape pattern (pack 1).
 *
 * The card plays the ten pack patterns natively (LightweaverShapePatterns.cpp)
 * from a small recipe, so a look is a few dozen bytes, not a recording:
 *
 *   { version: 1, kind: 'shape', id: <look id>, shape: 'petal-bloom',
 *     params: [a, b], palette: ['#rrggbb', ...] }
 *
 * This is exactly what LightweaverRecipe.cpp parseShape accepts: the shape name
 * is the pack id without `shape-`, params follow the pack's own `@param` order
 * (the card's table is the same order; shape-pattern-parity.mjs and
 * shapePatternNative.test.js hold both to it), and the palette is 2 to 8
 * colours. A param outside the pattern's range is REFUSED by the card, not
 * clamped, so it is clamped here and the preview and the wall cannot differ.
 *
 * The position table the pattern reads (cardShapeMap.js) travels separately:
 * see `resolveShapeMapForProject` and the config root `shapeMap`.
 */

import { PATTERN_PACK, PATTERN_PACK_ID } from './patternPack.js';
import { parseParamsFromCode } from './patternParams.js';
import { PALETTE_DEFAULT } from '../data.js';

export const SHAPE_RECIPE_VERSION = 1;
export const SHAPE_RECIPE_MAX_PARAMS = 2;
export const SHAPE_RECIPE_MIN_PALETTE = 2;
export const SHAPE_RECIPE_MAX_PALETTE = 8;
export const SHAPE_RECIPE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SHAPE_NEEDS_LAYOUT_MESSAGE = "This pattern needs the piece's layout. Draw the strips in Layout first.";
export const SHAPE_UNSUPPORTED_MESSAGE = 'Update this card to play shape patterns.';

const SHAPE_PREFIX = 'shape-';

const SHAPES = new Map(PATTERN_PACK.map(pattern => [pattern.id, Object.freeze({
  id: pattern.id,
  name: pattern.id.slice(SHAPE_PREFIX.length),
  params: Object.freeze(parseParamsFromCode(pattern.code).slice(0, SHAPE_RECIPE_MAX_PARAMS)),
})]));

export function isShapePatternId(id) {
  return SHAPES.has(String(id || '').trim().toLowerCase());
}

/** The card's shape name for a pack pattern id, or '' when it is not one. */
export function shapeNameForPatternId(id) {
  return SHAPES.get(String(id || '').trim().toLowerCase())?.name || '';
}

/** The ordered `{ name, value, min, max }` params of a shape pattern. */
export function shapePatternParams(id) {
  return SHAPES.get(String(id || '').trim().toLowerCase())?.params || [];
}

function hexColor(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(text) ? text : '';
}

function recipePalette(palette) {
  const colors = (Array.isArray(palette) ? palette : []).map(hexColor).filter(Boolean)
    .slice(0, SHAPE_RECIPE_MAX_PALETTE);
  return colors.length >= SHAPE_RECIPE_MIN_PALETTE ? colors : PALETTE_DEFAULT.map(hexColor).filter(Boolean);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * The nativeRecipe for one shape look.
 * `params` is an object keyed by the pack's param names; a missing or non-finite
 * entry takes the pattern's default, and every value is clamped to its range.
 */
export function compileShapeNativeRecipe({ id, patternId, params = {}, palette } = {}) {
  const shape = SHAPES.get(String(patternId || '').trim().toLowerCase());
  if (!shape) throw new RangeError(`"${patternId}" is not a shape pattern.`);
  const recipeId = String(id || '').trim().toLowerCase();
  if (!SHAPE_RECIPE_ID_PATTERN.test(recipeId) || recipeId.length > 64) {
    throw new RangeError('A shape look needs an id of 1 to 64 lowercase letters, digits and dashes.');
  }
  const source = params && typeof params === 'object' ? params : {};
  return {
    version: SHAPE_RECIPE_VERSION,
    kind: 'shape',
    id: recipeId,
    shape: shape.name,
    params: shape.params.map(param => {
      const number = Number(source[param.name]);
      return Number.isFinite(number) ? clamp(number, param.min, param.max) : param.value;
    }),
    palette: recipePalette(palette),
  };
}

/**
 * Validate a nativeRecipe of kind "shape" the way the card will, and return its
 * canonical form. Throws RangeError with a plain sentence on anything the card
 * would refuse.
 */
export function normalizeShapeNativeRecipe(value) {
  const fail = message => { throw new RangeError(`Shape recipe: ${message}`); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object.');
  const allowed = new Set(['version', 'kind', 'id', 'shape', 'params', 'palette']);
  if (Object.keys(value).some(key => !allowed.has(key))) fail('has a field the card does not read.');
  if (value.version !== SHAPE_RECIPE_VERSION || value.kind !== 'shape') fail('is not a version 1 shape recipe.');
  const id = String(value.id || '');
  if (!SHAPE_RECIPE_ID_PATTERN.test(id) || id.length > 64) fail('needs an id of 1 to 64 lowercase letters, digits and dashes.');
  const shape = SHAPES.get(`${SHAPE_PREFIX}${String(value.shape || '')}`);
  if (!shape) fail('names a shape this card does not play.');
  let params = [];
  if (value.params !== undefined) {
    if (!Array.isArray(value.params) || value.params.length > SHAPE_RECIPE_MAX_PARAMS) fail('params must be at most 2 numbers.');
    params = value.params.map((number, index) => {
      const limits = shape.params[index];
      if (typeof number !== 'number' || !Number.isFinite(number) || !limits
        || number < limits.min || number > limits.max) fail('a param is outside this pattern\'s range.');
      return number;
    });
  }
  const palette = Array.isArray(value.palette) ? value.palette : [];
  if (palette.length < SHAPE_RECIPE_MIN_PALETTE || palette.length > SHAPE_RECIPE_MAX_PALETTE
    || !palette.every(color => /^#[0-9a-fA-F]{6}$/.test(String(color)))) fail('needs 2 to 8 #rrggbb colours.');
  return {
    version: SHAPE_RECIPE_VERSION, kind: 'shape', id, shape: shape.name,
    ...(value.params !== undefined ? { params } : {}),
    palette: palette.map(color => color.toLowerCase()),
  };
}

/** True when a card config (or package) has a look that plays a shape recipe. */
export function runtimeConfigUsesShape(configOrPackage = {}) {
  const config = configOrPackage?.config || configOrPackage;
  return (Array.isArray(config?.looks) ? config.looks : []).some(look => look?.nativeRecipe?.kind === 'shape');
}

/**
 * The root `shapeMap` the config carries: which position table to read and how
 * many lights it holds. `{ sha, n }`, content addressed.
 */
export function shapeMapRef(shapeMap) {
  if (!shapeMap) return null;
  const sha = String(shapeMap.sha256 || shapeMap.sha || '');
  const n = Number(shapeMap.count ?? shapeMap.n);
  if (!/^[a-f0-9]{64}$/.test(sha) || !Number.isInteger(n) || n < 1) return null;
  return { sha, n };
}

export function shapeMapMediaFile(sha) {
  return `/positions/${sha}.lwpos`;
}

/**
 * The upload record for a position table, shaped like a recording asset so the
 * existing media gates (mediaAssets present, media verified) cover it.
 */
export function shapeMapMediaAsset(shapeMap, { label = 'LED positions' } = {}) {
  const ref = shapeMapRef(shapeMap);
  if (!ref || !(shapeMap.bytes instanceof Uint8Array)) return null;
  return {
    kind: 'positions',
    id: 'shape-map',
    label,
    file: shapeMapMediaFile(ref.sha),
    byteLength: shapeMap.bytes.byteLength,
    sha256: ref.sha,
    bytes: shapeMap.bytes,
  };
}

/**
 * Does the project play a shape pattern anywhere (playlist entry, saved look
 * default, start-up look)? Cheap, no config build: decides whether a position
 * table is worth building before a save.
 */
export function projectUsesShapePattern(standaloneController = {}) {
  const controller = standaloneController || {};
  if (isShapePatternId(controller.defaultLook?.patternId)) return true;
  if ((controller.playlist || []).some(item => item?.enabled !== false && isShapePatternId(item?.patternId))) return true;
  const comboIds = new Set((controller.playlist || []).filter(item => item?.enabled !== false && item?.lookId).map(item => item.lookId));
  return (controller.looks || []).some(look => comboIds.has(look?.id) && isShapePatternId(look?.defaultLook?.patternId));
}

/**
 * Build the position table for a save, when the project plays a shape pattern.
 * Async (SHA-256), so it runs in the save path before the synchronous config
 * build, and its result is passed in as `shapeMap`. Returns null when the
 * project has no shape look or no layout to read positions from; the card
 * client then refuses with SHAPE_NEEDS_LAYOUT_MESSAGE.
 */
export async function resolveShapeMapForProject({ standaloneController, strips = [], compiledWiring = null } = {}, { build } = {}) {
  if (!projectUsesShapePattern(standaloneController)) return null;
  if (!compiledWiring?.ok || !Array.isArray(strips) || !strips.length) return null;
  const buildShapeMap = build || (await import('./cardShapeMap.js')).buildShapeMap;
  const map = await buildShapeMap({ strips, compiledWiring });
  return map?.count > 0 ? { sha256: map.sha256, count: map.count, bytes: map.bytes } : null;
}

export { PATTERN_PACK_ID };
