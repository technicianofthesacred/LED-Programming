import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { validateCardHardwareManifest } from './generate-card-hardware-contract.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(await readFile(path.join(root, 'packages/lightweaver-contract/card-hardware.json'), 'utf8'));

test('N16R8 flash and PSRAM GPIOs cannot enter the output contract', () => {
  for (let pin = 26; pin <= 37; pin += 1) {
    assert.throws(
      () => validateCardHardwareManifest({ ...manifest, outputPins: [...manifest.outputPins, pin] }),
      /reserved.*flash.*PSRAM|flash.*PSRAM.*reserved/i,
      `GPIO ${pin} must not be offered as an LED output`,
    );
  }
});

test('GPIO 39 is permitted as an N16R8 LED output', () => {
  const outputPins = [...manifest.outputPins.filter((pin) => pin !== 39), 39];
  assert.deepEqual(validateCardHardwareManifest({ ...manifest, outputPins }).outputPins, outputPins);
});

test('the production output ceiling cannot exceed the authoring capacity', () => {
  assert.throws(
    () => validateCardHardwareManifest({
      ...manifest,
      limits: { ...manifest.limits, defaultOutputLimit: manifest.limits.maxOutputs + 1 },
    }),
    /defaultOutputLimit cannot exceed limits.maxOutputs/,
  );
});

test('the config file capacity is a uint32_t and never below the NVS capacity', () => {
  // 65536 does not fit the uint16_t the NVS capacity uses, so it has its own type.
  assert.equal(validateCardHardwareManifest(manifest).limits.configFileCapacityBytes, 65536);
  assert.throws(
    () => validateCardHardwareManifest({
      ...manifest,
      limits: { ...manifest.limits, configFileCapacityBytes: manifest.limits.configCapacityBytes - 1 },
    }),
    /configFileCapacityBytes cannot be smaller/,
  );
  assert.throws(
    () => validateCardHardwareManifest({ ...manifest, limits: { ...manifest.limits, configFileCapacityBytes: undefined } }),
    /positive integer/,
  );
});

test('the generated header declares the config file capacity as uint32_t', async () => {
  const { generateCardHardwareHeader } = await import('./generate-card-hardware-contract.mjs');
  assert.match(generateCardHardwareHeader(manifest), /constexpr uint32_t LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES = 65536;/);
});
