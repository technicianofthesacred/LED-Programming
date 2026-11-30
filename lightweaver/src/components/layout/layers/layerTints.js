import { flattenGrouping, stripIdsIn, unsortedStripIds } from '../../../lib/groupings.js';

// Colour that tells you what plays together. Arrange: one tint per layer, so two
// strips share a colour only when they sit in the same layer. Wiring: each pin
// keeps its hue and the tone alternates along the wire, so neighbours differ.

export const LOOSE_TINT = 'oklch(0.72 0.012 80)';

export function layerTint(index) {
  const hue = (28 + index * 137.508) % 360;
  return `oklch(0.78 0.105 ${Number(hue.toFixed(2))})`;
}

// A layer that holds exactly one GPIO's strips wears that GPIO's colour, so a
// freshly imported piece (one layer per pin) shows one colour per pin on the
// tab, the bar and the artwork. Any other layer gets a tint of its own.
export function arrangeTints(grouping, strips, gpioColors = null) {
  const stripTints = new Map();
  const layerTints = new Map();
  const pinColor = new Map();
  for (const group of gpioColors?.groups || []) for (const strip of group.strips) pinColor.set(strip.id, group.color);
  const used = new Set();
  const ownPinColor = layer => {
    const colors = new Set(stripIdsIn(layer).map(id => pinColor.get(id)));
    if (colors.size !== 1) return null;
    const [color] = colors;
    return color && !used.has(color) ? color : null;
  };
  let n = 0;
  for (const row of flattenGrouping(grouping)) {
    if (row.type === 'layer') {
      const pin = ownPinColor(row.layer);
      if (pin) used.add(pin);
      layerTints.set(row.layer.id, pin || layerTint(n));
      n += 1;
    } else if (!stripTints.has(row.stripId)) {
      stripTints.set(row.stripId, layerTints.get(row.parentId) || LOOSE_TINT);
    }
  }
  for (const stripId of unsortedStripIds(grouping || { layers: [] }, strips || [])) {
    if (!stripTints.has(stripId)) stripTints.set(stripId, LOOSE_TINT);
  }
  return { stripTints, layerTints };
}

const WIRE_LIGHT = 0.86;
const WIRE_DARK = 0.66;

export function wiringTone(color, index) {
  const lightness = index % 2 === 0 ? WIRE_LIGHT : WIRE_DARK;
  const match = /^oklch\(\s*[\d.]+\s+([\d.]+)\s+([\d.]+)/.exec(String(color || ''));
  return match ? `oklch(${lightness} ${match[1]} ${match[2]})` : color;
}

export function wiringTints(gpioColors) {
  const tints = new Map();
  for (const group of gpioColors?.groups || []) {
    group.strips.forEach((strip, index) => {
      if (!tints.has(strip.id)) tints.set(strip.id, wiringTone(group.color, index));
    });
  }
  return tints;
}
