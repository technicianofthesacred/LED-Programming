import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PATTERN_LAB_WORKER_BUDGETS,
  PATTERN_LAB_WORKER_REPLY_TYPES,
  PATTERN_LAB_WORKER_REQUEST_TYPES,
  clampPatternLabWorkerSampleCount,
  clonePatternLabWorkerGeometryForTransfer,
  compactPatternLabWorkerGeometry,
  createPatternLabWorkerReply,
  createPatternLabWorkerRequestSequencer,
  quantizePatternLabWorkerTime,
  shouldAcceptPatternLabWorkerReply,
  validatePatternLabWorkerAudioBands,
  validatePatternLabWorkerFrameReply,
  validatePatternLabWorkerGeometry,
  validatePatternLabWorkerRenderRequest,
} from './patternLabWorkerProtocol.js';

test('protocol exposes the exact request and reply vocabulary', () => {
  assert.deepEqual(PATTERN_LAB_WORKER_REQUEST_TYPES, ['initialize', 'render', 'cancel', 'dispose']);
  assert.deepEqual(PATTERN_LAB_WORKER_REPLY_TYPES, ['ready', 'frame', 'warning', 'error', 'stats']);
  assert.ok(Object.isFrozen(PATTERN_LAB_WORKER_REQUEST_TYPES));
  assert.ok(Object.isFrozen(PATTERN_LAB_WORKER_REPLY_TYPES));
});

test('request sequencer emits strictly increasing IDs for every request type', () => {
  const requests = createPatternLabWorkerRequestSequencer(7);
  assert.deepEqual(requests.next('initialize', { session: 'a' }), {
    type: 'initialize', requestId: 8, payload: { session: 'a' },
  });
  assert.deepEqual(requests.next('render'), { type: 'render', requestId: 9, payload: {} });
  assert.deepEqual(requests.next('cancel', { targetRequestId: 9 }), {
    type: 'cancel', requestId: 10, payload: { targetRequestId: 9 },
  });
  assert.deepEqual(requests.next('dispose'), { type: 'dispose', requestId: 11, payload: {} });
  assert.equal(requests.current(), 11);
});

test('request sequencer rejects unknown messages and unsafe starting IDs', () => {
  assert.throws(() => createPatternLabWorkerRequestSequencer(-1), RangeError);
  assert.throws(() => createPatternLabWorkerRequestSequencer(Number.MAX_SAFE_INTEGER), RangeError);
  assert.throws(() => createPatternLabWorkerRequestSequencer().next('unknown'), RangeError);
});

test('reply creation validates vocabulary and request identity', () => {
  assert.deepEqual(createPatternLabWorkerReply('ready', 3, { initialized: true }), {
    type: 'ready', requestId: 3, payload: { initialized: true },
  });
  assert.throws(() => createPatternLabWorkerReply('unknown', 3), RangeError);
  assert.throws(() => createPatternLabWorkerReply('frame', 0), RangeError);
});

test('stale and malformed worker replies are ignored', () => {
  assert.equal(shouldAcceptPatternLabWorkerReply({ type: 'frame', requestId: 12 }, 12), true);
  assert.equal(shouldAcceptPatternLabWorkerReply({ type: 'warning', requestId: 11 }, 12), false);
  assert.equal(shouldAcceptPatternLabWorkerReply({ type: 'unknown', requestId: 12 }, 12), false);
  assert.equal(shouldAcceptPatternLabWorkerReply(null, 12), false);
});

test('worker budgets encode the bounded Task 7 limits', () => {
  assert.deepEqual(PATTERN_LAB_WORKER_BUDGETS, {
    maxLayers: 3,
    previewSamples: 384,
    finalSamples: 1024,
    previewFps: 24,
    maxFrameBytes: 3072,
    maxSourcePixels: 16384,
    maxGeometryBytes: 512 * 1024,
    maxGeometryMetadataBytes: 64 * 1024,
    maxAllocationBytes: 4 * 1024 * 1024,
    renderWarningMs: 120,
    exportWarningMs: 250,
  });
  assert.ok(Object.isFrozen(PATTERN_LAB_WORKER_BUDGETS));
});

test('compacts static geometry once with authoritative bounds and hidden pixel metadata', () => {
  const visiblePixels = Array.from({ length: 500 }, (_, index) => ({ x: index, y: index % 7 }));
  const geometry = compactPatternLabWorkerGeometry({
    strips: [
      { id: 'visible', pixels: visiblePixels, speed: 1.2, brightness: 0.8, hueShift: 4 },
      { id: 'hidden-extreme', pixels: [{ x: 10000, y: -5000 }] },
    ],
    hidden: { 'hidden-extreme': true },
    bpm: 96,
    svgText: '<svg>must not cross the worker boundary</svg>',
  });

  assert.equal(geometry.sourcePixelCount, 501);
  assert.equal(geometry.visiblePixelCount, 500);
  assert.deepEqual(geometry.normalizationBounds, { minX: 0, minY: -5000, range: 10000 });
  assert.equal(geometry.coordinates.length, 1000);
  assert.equal(geometry.progress.length, 500);
  assert.equal(geometry.version, 2);
  assert.equal(geometry.reflectionProgress.length, 500);
  assert.equal(geometry.kaleidoscopeProgress.length, 500);
  assert.equal(geometry.reflectionDistance.length, 500);
  assert.equal(geometry.reflectionSegment.length, 500);
  assert.equal(geometry.reflectionPoint.length, 500);
  assert.equal(geometry.reflectionFlags.length, 500);
  assert.equal(geometry.strips.length, 1);
  assert.equal(geometry.strips[0].count, 500);
  assert.equal('svgText' in geometry, false);
  assert.deepEqual(validatePatternLabWorkerGeometry(geometry), geometry);
});

test('geometry compaction enforces source count and metadata bytes before dispatch', () => {
  assert.throws(() => compactPatternLabWorkerGeometry({
    strips: [{
      id: 'too-many',
      pixels: Array.from({ length: PATTERN_LAB_WORKER_BUDGETS.maxSourcePixels + 1 }, () => ({ x: 0, y: 0 })),
    }],
  }), /source pixels/);
  assert.throws(() => compactPatternLabWorkerGeometry({
    strips: [{ id: 'x'.repeat(PATTERN_LAB_WORKER_BUDGETS.maxGeometryMetadataBytes + 1), pixels: [{ x: 0, y: 0 }] }],
  }), /metadata/);
});

test('geometry transfer cloning leaves the cached typed snapshot reusable', () => {
  const cached = compactPatternLabWorkerGeometry({
    strips: [{ id: 'one', pixels: [{ x: 2, y: 3 }, { x: 4, y: 5 }] }],
  });
  const cloned = clonePatternLabWorkerGeometryForTransfer(cached);
  assert.notEqual(cloned.geometry.coordinates.buffer, cached.coordinates.buffer);
  assert.notEqual(cloned.geometry.progress.buffer, cached.progress.buffer);
  assert.equal(cloned.transfer.length, 8);
  assert.ok(cloned.transfer.includes(cloned.geometry.reflectionProgress.buffer));
  assert.ok(cloned.transfer.includes(cloned.geometry.reflectionFlags.buffer));
  assert.equal(cached.coordinates.byteLength, 32);
});

test('geometry carries source-local Kaleidoscope context through typed arrays', () => {
  const geometry = compactPatternLabWorkerGeometry({
    strips: [{
      id: 'ring',
      pixelCount: 8,
      pixels: Array.from({ length: 8 }, (_, index) => ({ x: index, y: 0 })),
      kaleidoscope: { enabled: true, pointCount: 4, startLed: 0, offsets: [0, 0, 0, 0] },
    }],
  });
  assert.deepEqual([...geometry.kaleidoscopeProgress], [0, 0.5, 1, 0.5, 0, 0.5, 1, 0.5]);
  assert.deepEqual([...geometry.reflectionSegment], [0, 0, 1, 1, 2, 2, 3, 3]);
  assert.deepEqual([...geometry.reflectionPoint], [0, -1, 1, -1, 2, -1, 3, -1]);
  assert.deepEqual([...geometry.reflectionFlags], [1, 0, 1, 0, 1, 0, 1, 0]);
});

test('worker-side geometry validation rejects forged non-finite typed values', () => {
  const geometry = compactPatternLabWorkerGeometry({
    strips: [{ id: 'one', pixels: [{ x: 2, y: 3 }, { x: 4, y: 5 }] }],
  });
  const forgedCoordinate = { ...geometry, coordinates: new Float64Array(geometry.coordinates) };
  forgedCoordinate.coordinates[1] = Number.NaN;
  assert.throws(() => validatePatternLabWorkerGeometry(forgedCoordinate), /coordinates/);
  const forgedProgress = { ...geometry, progress: new Float64Array(geometry.progress) };
  forgedProgress.progress[0] = 2;
  assert.throws(() => validatePatternLabWorkerGeometry(forgedProgress), /progress/);
});

test('sample counts clamp by preview or final render mode', () => {
  assert.equal(clampPatternLabWorkerSampleCount(900, 'preview'), 384);
  assert.equal(clampPatternLabWorkerSampleCount(900, 'final'), 900);
  assert.equal(clampPatternLabWorkerSampleCount(5000, 'export'), 1024);
  assert.equal(clampPatternLabWorkerSampleCount(0, 'preview'), 1);
});

test('preview time is quantized to the 24 fps budget while final and export times stay exact', () => {
  assert.equal(quantizePatternLabWorkerTime(1.039, 'preview'), 1);
  assert.equal(quantizePatternLabWorkerTime(1.05, 'preview'), 25 / 24);
  assert.equal(quantizePatternLabWorkerTime(1.049, 'final'), 1.049);
  assert.equal(quantizePatternLabWorkerTime(1.049, 'export'), 1.049);
});

test('render validation rejects layer and typed-allocation overflow', () => {
  const recipe = {
    version: 2,
    layers: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  };
  const renderOptions = {
    masterSpeed: 1,
    masterBrightness: 0.5,
    masterSaturation: 0.8,
    masterHueShift: 12,
    motionWeights: { drift: 0, flow: 1, pulse: 0, surge: 0 },
  };
  assert.deepEqual(validatePatternLabWorkerRenderRequest({
    mode: 'preview',
    sampleCount: 300,
    layerCount: 3,
    geometryBytes: 4096,
    allocationBytes: 1,
    time: 12,
    recipe,
    renderOptions,
  }), { mode: 'preview', sampleCount: 300, layerCount: 3, allocationBytes: 6196, audioBands: null });
  assert.throws(
    () => validatePatternLabWorkerRenderRequest({
      mode: 'preview', sampleCount: 10, layerCount: 4, time: 12, recipe, renderOptions,
    }),
    { name: 'RangeError', message: 'Pattern Lab worker supports at most 3 layers' },
  );
  assert.throws(
    () => validatePatternLabWorkerRenderRequest({
      mode: 'final',
      sampleCount: 10,
      layerCount: 3,
      geometryBytes: 4 * 1024 * 1024 + 1,
      time: 12,
      recipe,
      renderOptions,
    }),
    { name: 'RangeError', message: 'Pattern Lab worker allocation exceeds 4194304 bytes' },
  );
});

test('render validation rejects stale recipe counts and malformed final control contracts', () => {
  const valid = {
    mode: 'preview',
    sampleCount: 10,
    layerCount: 1,
    geometryBytes: 0,
    time: 12,
    recipe: { version: 2, layers: [{ id: 'layer' }] },
    renderOptions: {
      masterSpeed: 1,
      masterBrightness: 0.5,
      masterSaturation: 0.8,
      masterHueShift: 12,
      motionWeights: { drift: 0, flow: 1, pulse: 0, surge: 0 },
    },
  };
  for (const candidate of [
    { ...valid, layerCount: 0 },
    { ...valid, time: Number.NaN },
    { ...valid, time: '12' },
    { ...valid, recipe: { version: 1, layers: [{ id: 'layer' }] } },
    { ...valid, renderOptions: undefined },
    { ...valid, renderOptions: { ...valid.renderOptions, masterSpeed: 2 } },
    { ...valid, renderOptions: { ...valid.renderOptions, masterBrightness: -0.1 } },
    { ...valid, renderOptions: { ...valid.renderOptions, masterBrightness: null } },
    { ...valid, renderOptions: { ...valid.renderOptions, masterBrightness: '0.5' } },
    { ...valid, renderOptions: { ...valid.renderOptions, masterSaturation: Infinity } },
    { ...valid, renderOptions: { ...valid.renderOptions, masterHueShift: Number.NaN } },
    { ...valid, renderOptions: { ...valid.renderOptions, masterHueShift: null } },
    {
      ...valid,
      renderOptions: {
        ...valid.renderOptions,
        motionWeights: { drift: 0, flow: 0.5, pulse: 0, surge: 0 },
      },
    },
    {
      ...valid,
      renderOptions: {
        ...valid.renderOptions,
        motionWeights: { drift: 0, flow: '1', pulse: 0, surge: 0 },
      },
    },
  ]) {
    assert.throws(() => validatePatternLabWorkerRenderRequest(candidate));
  }
});

test('strict frame validation accepts bounded Uint32 indices and rejects malformed buffers', () => {
  const pending = {
    id: 9,
    mode: 'preview',
    expectedSampleCount: 2,
    visiblePixelCount: 2,
    time: 12.5,
    generation: 3,
  };
  const valid = {
    type: 'frame',
    requestId: 9,
    payload: {
      mode: 'preview',
      time: 12.5,
      generation: 3,
      patternLabControlsApplied: true,
      sampleCount: 2,
      totalSamples: 2,
      colors: new Uint8ClampedArray([1, 2, 3, 4, 5, 6]).buffer,
      indices: new Uint32Array([0, 1]).buffer,
    },
  };
  const frame = validatePatternLabWorkerFrameReply(valid, pending);
  assert.deepEqual([...frame.colors], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...frame.indices], [0, 1]);
  assert.equal(frame.patternLabControlsApplied, true);

  for (const payload of [
    { ...valid.payload, patternLabControlsApplied: false },
    { ...valid.payload, patternLabControlsApplied: undefined },
    { ...valid.payload, colors: new ArrayBuffer(5) },
    { ...valid.payload, indices: new Uint16Array([0, 1]).buffer },
    { ...valid.payload, indices: new Uint32Array([10, 9]).buffer },
    { ...valid.payload, indices: new Uint32Array([9, 9]).buffer },
    { ...valid.payload, indices: new Uint32Array([0, 2]).buffer },
    { ...valid.payload, colors: new ArrayBuffer(PATTERN_LAB_WORKER_BUDGETS.maxFrameBytes + 1) },
    {
      ...valid.payload,
      sampleCount: 1,
      colors: new Uint8ClampedArray([1, 2, 3]).buffer,
      indices: new Uint32Array([0]).buffer,
    },
    { ...valid.payload, mode: 'final' },
    { ...valid.payload, time: 12.6 },
    { ...valid.payload, generation: 4 },
  ]) {
    assert.throws(() => validatePatternLabWorkerFrameReply({ ...valid, payload }, pending));
  }
  assert.throws(() => validatePatternLabWorkerFrameReply(valid, { ...pending, id: 10 }));
});

test('live audio bands ride with each render request, not with the geometry', () => {
  const recipe = { version: 2, layers: [] };
  const renderOptions = {
    masterSpeed: 1,
    masterBrightness: 1,
    masterSaturation: 1,
    masterHueShift: 0,
    motionWeights: { drift: 0, flow: 1, pulse: 0, surge: 0 },
  };
  const request = audioBands => ({
    mode: 'preview', sampleCount: 10, layerCount: 0, time: 1, recipe, renderOptions, audioBands,
  });
  assert.equal(validatePatternLabWorkerRenderRequest(request(undefined)).audioBands, null);
  const given = { bass: 0.25, mid: 0.5, hi: 1, energy: 0.1 };
  const checked = validatePatternLabWorkerRenderRequest(request(given)).audioBands;
  assert.deepEqual(checked, given);
  assert.notEqual(checked, given, 'the render gets its own copy');
  assert.deepEqual(validatePatternLabWorkerAudioBands({ bass: 0, mid: 0, hi: 0 }), { bass: 0, mid: 0, hi: 0 });
  for (const bad of [
    { bass: 2, mid: 0, hi: 0 },
    { bass: -0.1, mid: 0, hi: 0 },
    { bass: 0, mid: Number.NaN, hi: 0 },
    { bass: 0, mid: 0 },
    { bass: '0.5', mid: 0, hi: 0 },
    { bass: 0, mid: 0, hi: 0, energy: Infinity },
    [0, 0, 0],
    'loud',
  ]) {
    assert.throws(() => validatePatternLabWorkerRenderRequest(request(bad)), { name: 'RangeError' });
  }
});

test('geometry built without audio bands carries none, so sound never forces a geometry resend', () => {
  const geometry = compactPatternLabWorkerGeometry({
    strips: [{ id: 'one', pixels: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }],
  });
  assert.equal(geometry.audioBands, null);
  const withBands = compactPatternLabWorkerGeometry({
    strips: [{ id: 'one', pixels: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }],
    audioBands: { bass: 1, mid: 1, hi: 1, energy: 1 },
  });
  assert.ok(withBands.geometryBytes > geometry.geometryBytes,
    'bands inside the geometry are what the Lab screen no longer sends');
});
