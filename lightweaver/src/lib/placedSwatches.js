// The placed look as swatches in the Layout Pattern panel: six small pictures,
// a sweep and rings in each of the three palettes, each drawn from the look it
// would turn on. Pure helpers only; the store lives in canvas/mirrorEcho.js.

import { PLACED_LOOK_PALETTES, normalizePlacedLook, placedLookStops } from './placedLook.js';
import { colourEffects } from './overlayEffects.js';

const MODES = ['sweep', 'rings'];
const STOP_COUNT = 16;

const capital = word => word.charAt(0).toUpperCase() + word.slice(1);
const sameColours = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One repeat of a placed look as a CSS gradient: a sweep runs left to right,
 * rings run from the centre out. Each stop is the full colour scaled by its
 * brightness, so the dark parts of the picture are dark here too.
 */
export function placedLookGradient(look, effects = null) {
  // An overlay's Hue and Tint show in its thumbnail (lib/overlayEffects.js).
  const recolour = colourEffects(effects) || (sample => sample);
  const stops = placedLookStops(look, 0, STOP_COUNT)
    .map(stop => ({ ...recolour({ rgb: stop.rgb.map(channel => channel * stop.level), level: stop.level }), offset: stop.offset }))
    .map(stop => `rgb(${stop.rgb.map(channel => Math.round(channel)).join(', ')}) ${(stop.offset * 100).toFixed(1)}%`)
    .join(', ');
  return look.mode === 'rings' ? `radial-gradient(circle closest-side, ${stops})` : `linear-gradient(90deg, ${stops})`;
}

// Sweep then rings for each palette: sweep-ember, rings-ember, sweep-tide, ...
export const PLACED_SWATCHES = Object.freeze(Object.keys(PLACED_LOOK_PALETTES).flatMap(palette => MODES.map(mode => {
  const colours = PLACED_LOOK_PALETTES[palette];
  return Object.freeze({
    id: `${mode}-${palette}`,
    // What a drag carries, so a lifted pattern swatch and a lifted placed swatch never share an id.
    dragId: `placed-${mode}-${palette}`,
    mode,
    palette,
    colours,
    label: `Placed ${mode}, ${palette}`,
    title: `${capital(mode)}, ${palette}. Click to place it on the artwork.`,
    gradient: placedLookGradient(normalizePlacedLook({ mode, colours })),
  });
})));

/** Whether this swatch is the placed look that is on now. */
export function isPlacedSwatchOn(look, swatch) {
  // A saved preset is a starting point, never "on": a click adds or applies it.
  if (swatch?.preset) return false;
  return Boolean(look) && look.mode === swatch.mode && sameColours(look.colours, swatch.colours);
}

/**
 * The strips a placed look is fitted to. `targetIds` names them (a layer's
 * strips, the selected strips, a drop target); with none, or none that exist,
 * it is every strip that is showing.
 */
export function placedFitStrips({ strips = [], hidden = {}, targetIds = null } = {}) {
  if (targetIds?.length) {
    const wanted = new Set(targetIds);
    const picked = strips.filter(strip => wanted.has(strip.id));
    if (picked.length) return picked;
  }
  return strips.filter(strip => !hidden[strip.id]);
}

/**
 * The placed look a swatch makes. With one already on, only its mode and
 * colours change and the frame and dials stay, unless `refit` asks for a frame
 * fitted to `fitStrips` again (a drop on a layer or a strip).
 */
export function placedLookFromSwatch(current, swatch, fitStrips = [], { refit = false } = {}) {
  const base = { mode: swatch.mode, colours: swatch.colours.map(colour => [...colour]) };
  if (current && !refit) return normalizePlacedLook({ ...current, ...base });
  if (current) return normalizePlacedLook({ ...current, ...base, frame: undefined }, { strips: fitStrips });
  return normalizePlacedLook(base, { strips: fitStrips });
}

/**
 * The owner's saved overlay presets (lib/overlayPresets.js) as placed
 * swatches, after the six built-in ones. Each carries its `preset`; its
 * picture shows with its Hue and Tint.
 */
export function presetSwatches(presets = []) {
  return (presets || []).map(preset => {
    const look = normalizePlacedLook(preset.picture || {});
    return Object.freeze({
      id: `preset-${preset.id}`,
      dragId: `placed-preset-${preset.id}`,
      mode: look.mode,
      colours: look.colours,
      label: preset.name,
      title: `${preset.name}. Click to place it on the artwork.`,
      gradient: placedLookGradient(look, preset.effects || null),
      preset,
    });
  });
}
