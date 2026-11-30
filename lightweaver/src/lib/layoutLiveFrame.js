import { playbackSlotsInStripFrame } from './wiringCompiler.js';
import { ledIntensity, ledRgb } from './previewVisuals.js';

// What the Layout artwork shows, as one frame for the card's live stream: hex
// colours ('rrggbb') in the card's physical pixel order. `frameByStrip` is the
// canvas's own Map (strip id -> { leds: [...] }), so the strip shows exactly
// what the artwork shows. Colours go out as the canvas reads them (`ledRgb`),
// unscaled, the same way a placed look's stream sends them; an LED the canvas
// draws as off (`ledIntensity` at or under 0.015) goes out black, as does a
// strip the Map does not have. Hidden strips are not blacked out: the card has
// no "hidden". Returns [] when the wiring cannot be followed.

const OFF = '000000';
const OFF_BELOW = 0.015;
const hex2 = value => value.toString(16).padStart(2, '0');

function ledHex(led) {
  if (!led || typeof led !== 'object' || ledIntensity(led) <= OFF_BELOW) return OFF;
  const { r, g, b } = ledRgb(led);
  return hex2(r) + hex2(g) + hex2(b);
}

export function layoutPhysicalFrame(frameByStrip, strips = [], compiledWiring = null) {
  if (!compiledWiring?.ok || !Array.isArray(compiledWiring.pixels) || !compiledWiring.pixels.length) return [];
  const find = frameByStrip && typeof frameByStrip.get === 'function' ? id => frameByStrip.get(id) : () => null;
  const logical = [];
  for (const strip of strips || []) {
    const leds = find(strip.id)?.leds;
    const count = Array.isArray(strip.pixels) ? strip.pixels.length : 0;
    for (let index = 0; index < count; index += 1) logical.push(ledHex(Array.isArray(leds) ? leds[index] : null));
  }
  return playbackSlotsInStripFrame(compiledWiring, strips || []).map(source => (source >= 0 ? logical[source] || OFF : OFF));
}
