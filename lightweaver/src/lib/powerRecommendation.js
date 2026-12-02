import { MAX_PRODUCTION_MAX_MILLIAMPS } from './cardRuntimeContract.js';

// Power is advice, not a rule (Adrian, 2026-12-02: "I don't want to have a
// power limit. I want a power recommendation ... and the span. Hardly ever do
// I have everything at full white."). Studio shows the range a piece of this
// many LEDs draws and the supply sizes that cover it. Nothing here blocks a
// save, and the card is not told to dim for power.

// What most looks draw, as a share of every LED at full white. Moving
// colours, gradients and dark gaps keep real looks well below all-white;
// a third is a generous everyday figure for animated pieces.
export const TYPICAL_FULL_WHITE_SHARE = 0.3;

// Headroom a supply should have over the draw it is meant to carry.
export const SUPPLY_HEADROOM = 1.25;

// Supply ratings people actually buy, in amps.
export const COMMON_SUPPLY_AMPS = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12.5, 15, 20, 25, 30, 40, 50, 60];

// Sent to the card as led.maxMilliamps for an installed project: the
// firmware's own upper clamp, so its limiter never engages for a single
// card's strip. Setup's bench cap (benchConfig.js) is separate and unchanged.
export const NO_POWER_LIMIT_MILLIAMPS = MAX_PRODUCTION_MAX_MILLIAMPS;

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function nearestSupplyAmps(amps) {
  const need = Number(amps);
  if (!Number.isFinite(need) || need <= 0) return COMMON_SUPPLY_AMPS[0];
  return COMMON_SUPPLY_AMPS.find(size => size >= need - 1e-9) ?? Math.ceil(need / 10) * 10;
}

export function recommendPowerRange({ ledCount, milliampsPerPixel } = {}) {
  const count = Math.max(0, Math.round(Number(ledCount) || 0));
  const perLed = Number(milliampsPerPixel) > 0 ? Number(milliampsPerPixel) : 0;
  if (!count || !perLed) return null;
  const fullWhiteAmps = round2((count * perLed) / 1000);
  const typicalAmps = round2(fullWhiteAmps * TYPICAL_FULL_WHITE_SHARE);
  return {
    ledCount: count,
    milliampsPerPixel: perLed,
    typicalAmps,
    fullWhiteAmps,
    supplyLowAmps: nearestSupplyAmps(typicalAmps * SUPPLY_HEADROOM),
    supplyHighAmps: nearestSupplyAmps(fullWhiteAmps * SUPPLY_HEADROOM),
  };
}

export function formatAmps(amps) {
  const value = Number(amps);
  if (!Number.isFinite(value)) return '';
  if (value >= 10) return `${Math.round(value * 10) / 10} A`;
  return `${Math.round(value * 100) / 100} A`;
}

export function formatSupplyRange(range) {
  if (!range) return '';
  return range.supplyLowAmps === range.supplyHighAmps
    ? `${formatAmps(range.supplyHighAmps)} supply`
    : `${formatAmps(range.supplyLowAmps)} to ${formatAmps(range.supplyHighAmps)} supply`;
}

// "Most looks draw about 0.15 A, all white 0.49 A."
export function describePowerDraw(range) {
  if (!range) return '';
  return `Most looks draw about ${formatAmps(range.typicalAmps)}, all white ${formatAmps(range.fullWhiteAmps)}.`;
}

// Where a stated supply sits in the range. Information only, never an error.
export function supplyFit(range, psuAmps) {
  const supply = Number(psuAmps);
  if (!range || !(supply > 0)) return null;
  if (supply >= range.fullWhiteAmps) return 'covers-all-white';
  if (supply >= range.typicalAmps) return 'covers-most-looks';
  return 'below-most-looks';
}
