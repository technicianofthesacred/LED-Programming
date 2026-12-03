// GPIO colors are schematic only. Keep the hue tied to the physical pin
// through reorder, import and reload, and vary lightness in wire order.
// Deep, quieter tones (Adrian, 2026-12-02): every hue still tells pins apart,
// but none glows as brightly as the lights themselves. One place sets them:
export const PIN_CHROMA = 0.06;
export const PIN_LIGHTNESS = 0.46;           // a pin, a layer, a lone strip
const WIRE_RANGE = [0.52, 0.38];             // first to last strip along a pin
const PIN_HUES = {
  4: 12, 5: 168, 6: 324, 7: 78, 15: 257,
  16: 146, 17: 302, 18: 235, 21: 55,
  38: 190, 39: 346, 40: 101, 41: 279, 42: 34, 47: 213, 48: 124,
};

export function pinTone(pin, lightness) {
  const hue = PIN_HUES[pin] ?? Math.round((pin * 137.508) % 360);
  return `oklch(${lightness} ${PIN_CHROMA} ${hue})`;
}

// A very dark shade of the pin's hue: the ground of its GPIO row, so everything
// listed under that row reads as belonging to it.
const GROUND_LIGHTNESS = 0.30;
const GROUND_CHROMA = 0.045;
export function pinGround(pin) {
  const hue = PIN_HUES[pin] ?? Math.round((pin * 137.508) % 360);
  return `oklch(${GROUND_LIGHTNESS} ${GROUND_CHROMA} ${hue})`;
}

export function createGpioColors(wiring, strips) {
  const stripById = new Map(strips.map(strip => [strip.id, strip]));
  const runsById = new Map(wiring.runs.filter(run => run.type === 'strip').map(run => [run.id, run]));
  const stripColors = new Map();
  const runColors = new Map();
  const layerPins = new Map();
  const pathColors = new Map();
  const groups = [];

  for (const output of wiring.outputs) {
    const runsByStrip = new Map();
    for (const runId of output.runIds) {
      const run = runsById.get(runId);
      if (!run || !stripById.has(run.source.stripId)) continue;
      const siblings = runsByStrip.get(run.source.stripId) || [];
      siblings.push(run);
      runsByStrip.set(run.source.stripId, siblings);
    }

    const firstStrips = [];
    const linkedStrips = [];
    const sectionCount = runsByStrip.size;
    let index = 0;
    for (const [stripId, runs] of runsByStrip) {
      const lightness = sectionCount === 1 ? PIN_LIGHTNESS : Number((WIRE_RANGE[0] - index * (WIRE_RANGE[0] - WIRE_RANGE[1]) / (sectionCount - 1)).toFixed(3));
      const color = pinTone(output.pin, lightness);
      index += 1;
      const strip = stripById.get(stripId);
      const routes = stripColors.get(stripId);
      if (routes) linkedStrips.push(strip);
      else firstStrips.push(strip);
      if (routes) routes.push({ color, runs });
      else stripColors.set(stripId, [{ color, runs }]);
      for (const run of runs) runColors.set(run.id, color);

      if (strip.sourceLayerId) {
        const pin = layerPins.get(strip.sourceLayerId);
        layerPins.set(strip.sourceLayerId, pin === undefined || pin === output.pin ? output.pin : null);
        const pathId = strip.sourcePathId || strip.sourceLayerId;
        pathColors.set(pathId, pathColors.has(pathId) ? null : color);
      }
    }
    groups.push({ output, strips: firstStrips, linkedStrips, sectionCount, color: pinTone(output.pin, PIN_LIGHTNESS) });
  }

  const unassigned = strips.filter(strip => !stripColors.has(strip.id));
  if (unassigned.length && groups[0]) {
    groups[0].strips.push(...unassigned);
    groups[0].sectionCount += unassigned.length;
  }

  return {
    groups: groups.filter(group => group.sectionCount),
    stripColors,
    runColors,
    pathColors,
    layerColors: new Map([...layerPins].filter(([, pin]) => pin !== null).map(([id, pin]) => [id, pinTone(pin, PIN_LIGHTNESS)])),
  };
}

export function schematicStripColor(strip, gpioColors) {
  const routes = gpioColors.stripColors.get(strip.id);
  if (routes?.length > 1) return 'var(--text-mid)';
  return routes?.[0]?.color || strip.color || 'var(--accent)';
}
