import test from 'node:test';
import assert from 'node:assert/strict';

import { CARD_PATTERN_BANK } from './cardPatternBank.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import {
  CARD_CONFIG_FILE_LIMIT_BYTES,
  CARD_CONFIG_STORAGE_LIMIT_BYTES,
  CardConfigCapacityError,
  cardConfigLimitBytes,
  cardStorageRoom,
  cardStorageRoomLine,
  compactCardStorageConfig,
  prepareCardStoragePayload,
} from './cardStoragePayload.js';

test('prepares all 19 playlist looks within the card flash storage limit', () => {
  const selectedPatterns = CARD_PATTERN_BANK.slice(0, 19);
  const runtimePackage = buildCardRuntimePackageFromProject({
    projectId: 'storage-limit-test',
    projectName: 'Storage Limit Test',
    strips: [{ id: 'test-strip', name: 'Test Strip', pixelCount: 4 }],
    standaloneController: {
      outputs: [{ id: 'out1', name: 'Output 1', pin: 16, pixels: 4 }],
      playlist: selectedPatterns.map((pattern, index) => ({
        id: pattern.id,
        type: 'pattern',
        patternId: pattern.id,
        label: pattern.label,
        enabled: true,
        createdAt: index,
      })),
    },
  });
  const verboseBytes = Buffer.byteLength(JSON.stringify(runtimePackage.config), 'utf8');

  assert.deepEqual(runtimePackage.config.led.outputs, [
    { id: 'out1', name: 'Output 1', pin: 16, pixels: 4, direction: 'forward', segments: [{ id: 'out1-full', count: 4, direction: 'forward' }] },
  ]);
  assert.ok(verboseBytes > CARD_CONFIG_STORAGE_LIMIT_BYTES, `expected verbose config over limit, got ${verboseBytes}`);

  const prepared = prepareCardStoragePayload(runtimePackage);

  assert.ok(prepared.bytes <= CARD_CONFIG_STORAGE_LIMIT_BYTES, `expected compact config within limit, got ${prepared.bytes}`);
  assert.deepEqual(prepared.config.looks.map(look => look.id), selectedPatterns.map(pattern => pattern.id));
  assert.deepEqual(
    reconstructFirmwareLookDefaults(prepared.config),
    runtimePackage.config.looks,
    'firmware defaults must reconstruct every original look field without semantic loss',
  );
  assert.equal('patterns' in prepared.config, false);
  assert.equal(prepared.bytes, Buffer.byteLength(prepared.json, 'utf8'));
});

test('retains non-default look fields while removing only firmware look defaults', () => {
  const config = {
    mode: 'website-flash',
    looks: [
      {
        id: 'aurora',
        label: 'Aurora',
        mode: 'procedural',
        preset: 'aurora',
        fps: 24,
        loop: true,
        fadeOutMs: 320,
        fadeInMs: 420,
        brightness: 0.65,
        studioNote: 'keep me',
      },
      {
        id: 'custom-look',
        label: 'Custom Look',
        mode: 'preset',
        preset: 'fire',
        fps: 30,
        loop: false,
        fadeOutMs: 321,
        fadeInMs: 421,
        brightness: 0.7,
        file: '/sequences/custom.lwseq',
      },
    ],
  };
  const original = structuredClone(config);

  const compact = compactCardStorageConfig(config);

  assert.deepEqual(config, original, 'caller input must not be mutated');
  assert.deepEqual(compact.looks[0], { id: 'aurora', label: 'Aurora', studioNote: 'keep me' });
  assert.deepEqual(compact.looks[1], config.looks[1]);
});

test('retains combo-zone identity and non-default values while removing zone defaults', () => {
  const compact = compactCardStorageConfig({
    looks: [{
      id: 'combo-gallery',
      label: 'Gallery Combo',
      mode: 'combo',
      preset: 'aurora',
      zones: [
        {
          id: 'outer',
          label: 'Outer Ring',
          patternId: 'fire',
          brightness: 1,
          speed: 1,
          hueShift: 0,
          customHue: 32,
          customSaturation: 230,
          customBreathe: false,
          customDrift: false,
          blackout: false,
        },
        {
          id: 'inner',
          label: 'Inner Ring',
          patternId: 'ocean',
          brightness: 0.8,
          speed: 1.2,
          hueShift: -8,
          customHue: 64,
          customSaturation: 200,
          customBreathe: true,
          customDrift: true,
          blackout: true,
          studioNote: 'keep this too',
        },
      ],
    }],
  });

  assert.deepEqual(compact.looks[0].zones[0], {
    id: 'outer',
    label: 'Outer Ring',
    patternId: 'fire',
  });
  assert.deepEqual(compact.looks[0].zones[1], {
    id: 'inner',
    label: 'Inner Ring',
    patternId: 'ocean',
    brightness: 0.8,
    speed: 1.2,
    hueShift: -8,
    customHue: 64,
    customSaturation: 200,
    customBreathe: true,
    customDrift: true,
    blackout: true,
    studioNote: 'keep this too',
  });
});

test('removes the encoder cycle metadata that firmware does not deserialize', () => {
  const compact = compactCardStorageConfig({
    controls: {
      encoder: {
        a: 10,
        patternCycleIds: ['aurora', 'fire'],
        futureEncoderOption: 'preserved',
      },
      next: 12,
    },
  });

  assert.deepEqual(compact.controls, {
    encoder: { a: 10, futureEncoderOption: 'preserved' },
    next: 12,
  });
});

test('never slices arrays while compacting', () => {
  const config = {
    patterns: [{ id: 'fallback-pattern' }],
    looks: Array.from({ length: 40 }, (_, index) => ({
      id: `look-${index}`,
      mode: 'combo',
      zones: Array.from({ length: 12 }, (_, zoneIndex) => ({
        id: `zone-${zoneIndex}`,
        patternId: 'aurora',
      })),
    })),
    zones: [{
      id: 'mapped-zone',
      ranges: Array.from({ length: 6 }, (_, index) => ({ start: index, count: 1 })),
    }],
    futureArray: Array.from({ length: 45 }, (_, index) => index),
  };

  const compact = compactCardStorageConfig(config);

  assert.equal(compact.looks.length, 40);
  assert.equal(compact.looks[0].zones.length, 12);
  assert.equal(compact.zones[0].ranges.length, 6);
  assert.deepEqual(compact.futureArray, config.futureArray);
});

test('preserves only the bounded Kaleidoscope wire contract while compacting', () => {
  const mapping = {
    enabled: true,
    label: 'Studio-only label',
    id: 'frame',
    zoneId: 'frame',
    pixelCount: 400,
    pointCount: 4,
    startLed: 100,
    offsets: [0, -1, 2, 0],
    spans: [{ start: 0, count: 400, sourceStart: 0, sourceStep: 1 }],
  };

  const compact = compactCardStorageConfig({ kaleidoscopeMappings: [mapping] });

  assert.deepEqual(compact.kaleidoscopeMappings, [{
    id: 'frame',
    zoneId: 'frame',
    pixelCount: 400,
    pointCount: 4,
    startLed: 100,
    offsets: [0, -1, 2, 0],
    spans: [{ start: 0, count: 400, sourceStart: 0, sourceStep: 1 }],
  }]);
  assert.equal(mapping.enabled, true, 'caller input must stay immutable');
  assert.equal(mapping.label, 'Studio-only label');
});

test('keeps representative 400- and 453-pixel reflection packages within 3968 bytes', () => {
  for (const pixelCount of [400, 453]) {
    for (const pointCount of [4, 6, 8]) {
      const runtimePackage = mappedRuntimePackage({ pixelCount, pointCount });
      const prepared = prepareCardStoragePayload(runtimePackage);
      assert.ok(
        prepared.bytes <= CARD_CONFIG_STORAGE_LIMIT_BYTES,
        `${pixelCount}/${pointCount} package used ${prepared.bytes} bytes`,
      );
      assert.equal(prepared.config.kaleidoscopeMappings[0].pointCount, pointCount);
    }
  }
});

test('rejects a worst valid 453-point package before transport when serialized config exceeds 3968 bytes', () => {
  const selectedPatterns = CARD_PATTERN_BANK.slice(0, 19);
  const playlist = selectedPatterns.map((pattern, index) => ({
    id: pattern.id,
    type: 'pattern',
    patternId: pattern.id,
    label: pattern.label,
    enabled: true,
    createdAt: index,
  }));
  const pixelCounts = [453, 453, 118];
  let start = 0;
  const kaleidoscopeMappings = pixelCounts.map((pixelCount, index) => {
    const mapping = {
      id: `frame-${index + 1}`,
      zoneId: `frame-${index + 1}`,
      pixelCount,
      pointCount: pixelCount,
      startLed: 0,
      offsets: Array(pixelCount).fill(0),
      spans: [{ start, count: pixelCount, sourceStart: 0, sourceStep: 1 }],
    };
    start += pixelCount;
    return mapping;
  });
  start = 0;
  const zones = pixelCounts.map((pixelCount, index) => {
    const zone = { id: `frame-${index + 1}`, label: `Frame ${index + 1}`, ranges: [{ start, count: pixelCount }] };
    start += pixelCount;
    return zone;
  });
  const runtimePackage = buildCardRuntimePackageFromProject({
    projectId: 'worst-valid-453-point-package',
    projectName: 'Worst valid 453-point package',
    strips: pixelCounts.map((pixelCount, index) => ({ id: `frame-${index + 1}`, pixelCount })),
    compiledWiring: {
      ok: true,
      totalPixels: 1024,
      outputs: [{ id: 'out1', name: 'Output 1', pin: 16, pixels: 1024, start: 0, count: 1024 }],
      zones,
      kaleidoscopeMappings,
    },
    standaloneController: { playlist },
  });

  assert.throws(
    () => prepareCardStoragePayload(runtimePackage),
    error => error instanceof CardConfigCapacityError
      && error.bytes > CARD_CONFIG_STORAGE_LIMIT_BYTES
      && /Kaleidoscope reflection points/i.test(error.message),
  );
});

test('keeps patterns when there are no persisted looks', () => {
  const compact = compactCardStorageConfig({
    patterns: [{ id: 'aurora', label: 'Aurora', mode: 'procedural' }],
    looks: [],
  });

  assert.deepEqual(compact.patterns, [{ id: 'aurora', label: 'Aurora', mode: 'procedural' }]);
  assert.deepEqual(compact.looks, []);
});

test('preserves an object-valued config key when the input is a raw config', () => {
  const rawConfig = {
    mode: 'website-flash',
    futureRootField: 'keep this',
    config: { futureNestedField: true },
    looks: [{ id: 'aurora', mode: 'procedural', preset: 'aurora' }],
  };

  const compact = compactCardStorageConfig(rawConfig);

  assert.equal(compact.mode, undefined); // the card's own default
  assert.equal(compact.futureRootField, 'keep this');
  assert.deepEqual(compact.config, { futureNestedField: true });
  assert.deepEqual(compact.looks, [{ id: 'aurora' }]);
});

test('throws an exact UTF-8 capacity error for an oversized compact combo', () => {
  const config = {
    piece: { name: '🔥 Gallery Piece' },
    looks: [{
      id: 'oversized-combo',
      label: 'Oversized Combo',
      mode: 'combo',
      zones: [{
        id: 'zone-one',
        patternId: 'aurora',
        studioMetadata: 'x'.repeat(4200),
      }],
    }],
  };
  const expectedJson = JSON.stringify(compactCardStorageConfig(config));
  const expectedBytes = Buffer.byteLength(expectedJson, 'utf8');

  assert.throws(
    () => prepareCardStoragePayload({ format: 'lightweaver-card-runtime-package', config }),
    error => {
      assert.ok(error instanceof CardConfigCapacityError);
      assert.equal(error.name, 'CardConfigCapacityError');
      assert.equal(error.reason, 'config-too-large');
      assert.equal(error.bytes, expectedBytes);
      assert.equal(error.maxBytes, CARD_CONFIG_STORAGE_LIMIT_BYTES);
      assert.equal(
        error.message,
        `Card configuration is ${expectedBytes} bytes, exceeding the ${CARD_CONFIG_STORAGE_LIMIT_BYTES}-byte flash storage limit. Reduce playlist looks, combo zones, or Kaleidoscope reflection points, then try again.`,
      );
      return true;
    },
  );
});

function mappedRuntimePackage({ pixelCount, pointCount, playlist = [] }) {
  const mapping = {
    id: 'frame',
    zoneId: 'frame',
    pixelCount,
    pointCount,
    startLed: 0,
    offsets: Array(pointCount).fill(0),
    spans: [{ start: 0, count: pixelCount, sourceStart: 0, sourceStep: 1 }],
  };
  return buildCardRuntimePackageFromProject({
    projectId: `mapped-${pixelCount}-${pointCount}`,
    projectName: `Mapped ${pixelCount}/${pointCount}`,
    strips: [{ id: 'frame', name: 'Frame', pixelCount }],
    compiledWiring: {
      ok: true,
      totalPixels: pixelCount,
      outputs: [{ id: 'out1', name: 'Output 1', pin: 16, pixels: pixelCount, start: 0, count: pixelCount }],
      zones: [{ id: 'frame', label: 'Frame', ranges: [{ start: 0, count: pixelCount }] }],
      kaleidoscopeMappings: [mapping],
    },
    standaloneController: { playlist },
  });
}

function reconstructFirmwareLookDefaults(config = {}) {
  return config.looks.map(look => ({
    ...look,
    mode: look.mode ?? (config.mode === 'sd-sequence' ? 'sequence' : 'procedural'),
    preset: look.preset ?? look.id,
    fps: look.fps ?? 24,
    loop: look.loop ?? true,
    fadeOutMs: look.fadeOutMs ?? 320,
    fadeInMs: look.fadeInMs ?? 420,
    brightness: look.brightness ?? 0.65,
    ...(Array.isArray(look.zones) ? { zones: look.zones.map(reconstructFirmwareZoneDefaults) } : {}),
  }));
}

function reconstructFirmwareZoneDefaults(zone = {}) {
  return {
    ...zone,
    brightness: zone.brightness ?? 1,
    speed: zone.speed ?? 1,
    hueShift: zone.hueShift ?? 0,
    customHue: zone.customHue ?? 32,
    customSaturation: zone.customSaturation ?? 230,
    customBreathe: zone.customBreathe ?? false,
    customDrift: zone.customDrift ?? false,
    blackout: zone.blackout ?? false,
  };
}

const capable = (configStorageBytes, version = 1) => ({
  capabilities: { configFileStore: version },
  limits: { configStorageBytes },
});

test('the card limit is the reported room for a card with the file store, capped at 65,536', () => {
  assert.equal(CARD_CONFIG_FILE_LIMIT_BYTES, 65536);
  assert.equal(cardConfigLimitBytes(capable(65536)), 65536);
  assert.equal(cardConfigLimitBytes(capable(40000)), 40000);
  assert.equal(cardConfigLimitBytes(capable(1_000_000)), 65536);
  // A capable card reporting less room than the fixed limit is believed.
  assert.equal(cardConfigLimitBytes(capable(2000)), 2000);
});

test('the card limit stays at the fixed limit for anything else', () => {
  for (const reported of [0, -5, NaN, 'lots', null, undefined]) {
    assert.equal(cardConfigLimitBytes(capable(reported)), CARD_CONFIG_STORAGE_LIMIT_BYTES, String(reported));
  }
  assert.equal(cardConfigLimitBytes(capable(65536, 0)), CARD_CONFIG_STORAGE_LIMIT_BYTES);
  // Older cards report the field with the old meaning and no capability.
  assert.equal(cardConfigLimitBytes({ capabilities: {}, limits: { configStorageBytes: 3968 } }), CARD_CONFIG_STORAGE_LIMIT_BYTES);
  assert.equal(cardConfigLimitBytes({ limits: { configStorageBytes: 3009 } }), CARD_CONFIG_STORAGE_LIMIT_BYTES);
  assert.equal(cardConfigLimitBytes({ capabilities: { configFileStore: 1 } }), CARD_CONFIG_STORAGE_LIMIT_BYTES);
  assert.equal(cardConfigLimitBytes(undefined), CARD_CONFIG_STORAGE_LIMIT_BYTES);
  assert.equal(cardConfigLimitBytes(null), CARD_CONFIG_STORAGE_LIMIT_BYTES);
  assert.equal(cardConfigLimitBytes({}), CARD_CONFIG_STORAGE_LIMIT_BYTES);
});

test('a 20,000 byte config is accepted for a card with the file store and refused for an older card', () => {
  const config = { looks: [{ id: 'big', label: 'Big', studioMetadata: 'x'.repeat(20000) }] };
  const pkg = { format: 'lightweaver-card-runtime-package', config };
  const prepared = prepareCardStoragePayload(pkg, { maxBytes: cardConfigLimitBytes(capable(65536)) });
  assert.ok(prepared.bytes > 20000 && prepared.bytes < 65536);
  assert.throws(
    () => prepareCardStoragePayload(pkg, { maxBytes: cardConfigLimitBytes({ capabilities: {}, limits: { configStorageBytes: 3968 } }) }),
    error => error instanceof CardConfigCapacityError && error.maxBytes === CARD_CONFIG_STORAGE_LIMIT_BYTES,
  );
});

test('the room line shows the limit of the connected card', () => {
  const pkg = { format: 'lightweaver-card-runtime-package', config: { looks: [{ id: 'a', label: 'A' }] } };
  const room = cardStorageRoom(pkg, { maxBytes: cardConfigLimitBytes(capable(65536)) });
  assert.equal(room.limit, 65536);
  assert.match(cardStorageRoomLine(room), /of 65,536 bytes/);
});
