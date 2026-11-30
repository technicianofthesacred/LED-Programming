import { flattenGrouping, unsortedStripIds } from '../../../lib/groupings.js';

// Colour that tells you what plays together. Arrange: one tint per layer, so two
// strips share a colour only when they sit in the same layer. Wiring: each pin
// keeps its hue and the tone alternates along the wire, so neighbours differ.

export const LOOSE_TINT = 'oklch(0.72 0.012 80)';

export function layerTint(index) {
  const hue = (28 + index * 137.508) % 360;
  return `oklch(0.78 0.105 ${Number(hue.toFixed(2))})`;
}

export function arrangeTints(grouping, strips) {
  const stripTints = new Map();
  const layerTints = new Map();
  let n = 0;
  for (const row of flattenGrouping(grouping)) {
    if (row.type === 'layer') {
      layerTints.set(row.layer.id, layerTint(n));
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
