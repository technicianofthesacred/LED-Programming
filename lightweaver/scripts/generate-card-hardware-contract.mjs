import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = path.join(root, 'packages/lightweaver-contract/card-hardware.json');
const headerPath = path.join(root, 'firmware/lightweaver-controller/src/LightweaverHardwareContract.h');

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
  return value;
}

// The generated header pins each limit to a fixed-width C++ type. A manifest
// value that overflows its type would be silently truncated by the template
// literal (65536 -> a uint16_t of 0), so the ceiling is enforced here rather
// than discovered on a card. maxPixels shares the uint16_t ceiling with the
// firmware's `totalPixels` / `OutputConfig.start`; widening past it is a
// firmware type change, not a contract edit. configFileCapacityBytes (the
// playable project when the card keeps it as a file, firmware 1.4.0) is
// emitted as a uint32_t because 65536 does not fit a uint16_t;
// configCapacityBytes stays the 3,968-byte NVS limit older cards accept.
const LIMIT_CEILINGS = {
  maxOutputs: 0xff,
  defaultOutputLimit: 0xff,
  maxPixels: 0xffff,
  maxZones: 0xff,
  maxRangesPerZone: 0xff,
  configCapacityBytes: 0xffff,
  configFileCapacityBytes: 0xffffffff,
  maxPlaylistEntries: 0xff,
};

// ESP32-S3 N16R8 uses this entire range for SPI flash and octal PSRAM.
// A GPIO value in range 0-48 is not necessarily available on this module.
const N16R8_MEMORY_PINS = new Set(Array.from({ length: 12 }, (_, index) => 26 + index));

function boundedInteger(value, label, ceiling) {
  const parsed = positiveInteger(value, label);
  if (parsed > ceiling) {
    throw new RangeError(`${label} must be at most ${ceiling} — the generated header's C++ type would truncate it.`);
  }
  return parsed;
}

export function validateCardHardwareManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new TypeError('Hardware contract must be an object.');
  }
  const contractVersion = positiveInteger(manifest.contractVersion, 'contractVersion');
  const outputPins = manifest.outputPins;
  if (!Array.isArray(outputPins) || outputPins.length === 0) {
    throw new TypeError('outputPins must be a non-empty array.');
  }
  const uniquePins = new Set();
  for (const pin of outputPins) {
    if (!Number.isSafeInteger(pin) || pin < 0 || pin > 48) {
      throw new RangeError(`outputPins must contain a safe GPIO value (0-48): ${pin}`);
    }
    if (N16R8_MEMORY_PINS.has(pin)) {
      throw new RangeError(`GPIO ${pin} is reserved for N16R8 flash and PSRAM and cannot be an outputPin.`);
    }
    if (uniquePins.has(pin)) throw new RangeError(`outputPins must be unique: ${pin}`);
    uniquePins.add(pin);
  }
  const limits = manifest.limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new TypeError('limits must be an object.');
  }
  const normalized = {
    contractVersion,
    outputPins: [...outputPins],
    limits: {
      maxOutputs: boundedInteger(limits.maxOutputs, 'limits.maxOutputs', LIMIT_CEILINGS.maxOutputs),
      defaultOutputLimit: boundedInteger(limits.defaultOutputLimit, 'limits.defaultOutputLimit', LIMIT_CEILINGS.defaultOutputLimit),
      maxPixels: boundedInteger(limits.maxPixels, 'limits.maxPixels', LIMIT_CEILINGS.maxPixels),
      maxZones: boundedInteger(limits.maxZones, 'limits.maxZones', LIMIT_CEILINGS.maxZones),
      maxRangesPerZone: boundedInteger(limits.maxRangesPerZone, 'limits.maxRangesPerZone', LIMIT_CEILINGS.maxRangesPerZone),
      configCapacityBytes: boundedInteger(limits.configCapacityBytes, 'limits.configCapacityBytes', LIMIT_CEILINGS.configCapacityBytes),
      configFileCapacityBytes: boundedInteger(limits.configFileCapacityBytes, 'limits.configFileCapacityBytes', LIMIT_CEILINGS.configFileCapacityBytes),
      maxPlaylistEntries: boundedInteger(limits.maxPlaylistEntries, 'limits.maxPlaylistEntries', LIMIT_CEILINGS.maxPlaylistEntries),
    },
  };
  if (normalized.outputPins.length < normalized.limits.maxOutputs) {
    throw new RangeError('outputPins must cover every configured output.');
  }
  if (normalized.limits.configFileCapacityBytes < normalized.limits.configCapacityBytes) {
    throw new RangeError('limits.configFileCapacityBytes cannot be smaller than limits.configCapacityBytes.');
  }
  if (normalized.limits.defaultOutputLimit > normalized.limits.maxOutputs) {
    throw new RangeError('limits.defaultOutputLimit cannot exceed limits.maxOutputs.');
  }
  return normalized;
}

export function generateCardHardwareHeader(manifest) {
  const contract = validateCardHardwareManifest(manifest);
  const { limits } = contract;
  return `#pragma once\n\n// Generated from packages/lightweaver-contract/card-hardware.json. Do not edit.\n\n#include <cstddef>\n#include <cstdint>\n\nconstexpr uint8_t LW_CARD_HARDWARE_CONTRACT_VERSION = ${contract.contractVersion};\nconstexpr uint8_t LW_CARD_HARDWARE_OUTPUT_GPIOS[] = {${contract.outputPins.join(', ')}};\nconstexpr size_t LW_CARD_HARDWARE_OUTPUT_GPIO_COUNT =\n    sizeof(LW_CARD_HARDWARE_OUTPUT_GPIOS) / sizeof(LW_CARD_HARDWARE_OUTPUT_GPIOS[0]);\nconstexpr uint8_t LW_CARD_HARDWARE_MAX_OUTPUTS = ${limits.maxOutputs};\nconstexpr uint8_t LW_CARD_HARDWARE_DEFAULT_OUTPUT_LIMIT = ${limits.defaultOutputLimit};\nconstexpr uint16_t LW_CARD_HARDWARE_MAX_PIXELS = ${limits.maxPixels};\nconstexpr uint8_t LW_CARD_HARDWARE_MAX_ZONES = ${limits.maxZones};\nconstexpr uint8_t LW_CARD_HARDWARE_MAX_RANGES_PER_ZONE = ${limits.maxRangesPerZone};\nconstexpr uint16_t LW_CARD_HARDWARE_CONFIG_CAPACITY_BYTES = ${limits.configCapacityBytes};\nconstexpr uint32_t LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES = ${limits.configFileCapacityBytes};\nconstexpr uint8_t LW_CARD_HARDWARE_MAX_PLAYLIST_ENTRIES = ${limits.maxPlaylistEntries};\n`;
}

export async function writeCardHardwareHeader({ source = manifestPath, target = headerPath } = {}) {
  const manifest = JSON.parse(await readFile(source, 'utf8'));
  const header = generateCardHardwareHeader(manifest);
  await writeFile(target, header);
  return header;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await writeCardHardwareHeader();
}
