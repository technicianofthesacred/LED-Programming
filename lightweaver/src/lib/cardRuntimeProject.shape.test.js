import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { buildShapeMap } from './cardShapeMap.js';
import { prepareCardStoragePayload } from './cardStoragePayload.js';
import { assertCardShapeSupport, pushConfigToCard } from './cardPushClient.js';
import { installRecordedMediaForRuntimePackage } from './cardRecordedMedia.js';
import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { getCardPatternById, getCardPatternRuntimeId, orderedCardPatterns, SHAPE_CARD_PATTERNS } from './cardPatternBank.js';
import { DEFAULT_CARD_PATTERN_BANK } from './cardRuntimeContract.js';
import { SHAPE_NEEDS_LAYOUT_MESSAGE, SHAPE_UNSUPPORTED_MESSAGE } from './shapePatternNative.js';

const strips = [{ id: 'a', name: 'A', pixels: Array.from({ length: 6 }, (_, i) => ({ x: i * 10, y: (i % 2) * 8 })) }];
const wiring = makeDefaultWiring(strips);
const compiledWiring = compileWiring({ wiring, strips });
assert.equal(compiledWiring.ok, true);

const controller = (playlist, extra = {}) => ({ playlist, ...extra });
const shapeEntry = { id: 'shape-petal-bloom', type: 'pattern', patternId: 'shape-petal-bloom', label: 'Petal Bloom', enabled: true };
const fireEntry = { id: 'fire', type: 'pattern', patternId: 'fire', label: 'Fire', enabled: true };

function build(playlist, options = {}) {
  return buildCardRuntimePackageFromProject({
    projectId: 'shape-project', projectName: 'Shape', strips, wiring, compiledWiring,
    standaloneController: controller(playlist), ...options,
  });
}

test('the bank lists the ten pack patterns, but never as a preset and never in the default set', () => {
  assert.equal(SHAPE_CARD_PATTERNS.length, 10);
  for (const pattern of SHAPE_CARD_PATTERNS) {
    assert.equal(getCardPatternById(pattern.id), pattern);
    assert.equal(pattern.requiresCapability, 'shapePatterns');
    assert.equal(pattern.previewPatternId, pattern.id);
    assert.equal(pattern.mode, 'procedural');
    assert.equal(pattern.preset, undefined);
    assert.equal(getCardPatternRuntimeId(pattern), pattern.id, 'never aliased to an older preset');
  }
  assert.equal(DEFAULT_CARD_PATTERN_BANK.some(pattern => pattern.shape), false);
  assert.equal(orderedCardPatterns(['shape-petal-bloom', 'fire']).map(pattern => pattern.id).join(), 'fire');
  assert.equal(orderedCardPatterns(['shape-petal-bloom']).some(pattern => pattern.shape), false);
});

test('a shape playlist entry compiles to a procedural look with a shape nativeRecipe and a root shapeMap', async () => {
  const shapeMap = await buildShapeMap({ strips, compiledWiring });
  const pkg = build([shapeEntry, fireEntry], { shapeMap, palette: ['#ff0000', '#0000ff'] });
  const [shape, fire] = pkg.config.looks;
  assert.equal(shape.id, 'shape-petal-bloom');
  assert.equal(shape.preset, shape.id);
  assert.equal(shape.nativeRecipe.kind, 'shape');
  assert.equal(shape.nativeRecipe.shape, 'petal-bloom');
  assert.deepEqual(shape.nativeRecipe.params, [6, 0.5]);
  assert.deepEqual(shape.nativeRecipe.palette, ['#ff0000', '#0000ff']);
  assert.ok(shape.zones.every(zone => zone.patternId === shape.id));
  assert.equal(fire.nativeRecipe, undefined, 'the old 1D path is untouched');
  assert.equal(fire.preset, 'fire');
  assert.deepEqual(pkg.config.shapeMap, { sha: shapeMap.sha256, n: 6 });
  assert.equal(pkg.config.patterns.some(pattern => pattern.id.startsWith('shape-')), false, 'no shape id travels as a plain preset');
  assert.ok(pkg.config.zones.every(zone => !zone.patternId.startsWith('shape-')));
  const asset = pkg.mediaAssets.find(item => item.kind === 'positions');
  assert.equal(asset.file, `/positions/${shapeMap.sha256}.lwpos`);
  assert.equal(asset.sha256, shapeMap.sha256);
  const payload = prepareCardStoragePayload(pkg);
  assert.ok(payload.bytes <= 3968, 'the meter counts the real serialised config, shape look and map included');
  assert.match(payload.json, /"kind":"shape"/);
  assert.match(payload.json, new RegExp(`"shapeMap":\\{"sha":"${shapeMap.sha256}","n":6\\}`));
});

test('a project with no shape look carries no shapeMap and no position upload, even if one is supplied', async () => {
  const shapeMap = await buildShapeMap({ strips, compiledWiring });
  const pkg = build([fireEntry], { shapeMap });
  assert.equal('shapeMap' in pkg.config, false);
  assert.equal(pkg.mediaAssets, undefined);
  assert.doesNotMatch(JSON.stringify(pkg.config), /shapeMap|"kind":"shape"/);
});

test('a shape look without a map builds, and the card client refuses it before anything is sent', async () => {
  const pkg = build([shapeEntry]);
  assert.equal(pkg.config.shapeMap, undefined);
  const capable = { capabilities: { shapePatterns: 1 } };
  assert.throws(() => assertCardShapeSupport(pkg, capable), error => error.reason === 'shape-layout-missing' && error.message === SHAPE_NEEDS_LAYOUT_MESSAGE);
  const withMap = build([shapeEntry], { shapeMap: await buildShapeMap({ strips, compiledWiring }) });
  assert.equal(assertCardShapeSupport(withMap, capable), true);
  assert.throws(() => assertCardShapeSupport(withMap, { capabilities: {} }), error => error.reason === 'shape-unsupported' && error.message === SHAPE_UNSUPPORTED_MESSAGE);
  assert.throws(() => assertCardShapeSupport(withMap, undefined), error => error.reason === 'shape-unsupported');
  assert.equal(assertCardShapeSupport(build([fireEntry]), { capabilities: {} }), true, 'old cards are untouched by non-shape projects');
});

test('pushConfigToCard refuses a shape look on an old card with nothing sent', async () => {
  const pkg = build([shapeEntry], { shapeMap: await buildShapeMap({ strips, compiledWiring }) });
  const sent = [];
  await assert.rejects(
    pushConfigToCard(pkg, {
      host: 'lightweaver.local', transport: 'bridge', mediaVerified: true,
      cardEvidence: { capabilities: {} },
      bridgeRequestImpl: async (type, body) => { sent.push(type); return {}; },
    }),
    error => error.reason === 'shape-unsupported' && error.message === SHAPE_UNSUPPORTED_MESSAGE,
  );
  assert.equal(sent.includes('config'), false, 'the config is never posted');
});

test('the position table uploads through the media path, named exactly as the config names it', async () => {
  const shapeMap = await buildShapeMap({ strips, compiledWiring });
  const pkg = build([shapeEntry], { shapeMap });
  const calls = [];
  const reply = {
    'media-begin': body => (body.file ? { uploadId: 'u1', chunkBytes: 2048 } : { batchId: 'b1', chunkBytes: 2048 }),
    'media-chunk': body => ({ received: body.offset + Buffer.from(body.data, 'base64').length }),
    'media-commit': () => ({ ok: true, file: pkg.mediaAssets[0].file, bytes: shapeMap.bytes.length, sha256: shapeMap.sha256 }),
    'media-read': () => ({ ok: true, file: pkg.mediaAssets[0].file, bytes: shapeMap.bytes.length, sha256: shapeMap.sha256 }),
    'media-abort': () => ({ ok: true }),
    'owner-capability': () => ({ capability: 'cap' }),
  };
  const result = await installRecordedMediaForRuntimePackage(pkg, {
    host: 'lightweaver.local', transport: 'bridge',
    readEvidence: async () => ({ cardId: 'lw-1', capabilities: { sequenceMedia: { version: 2, maxBytes: 1 << 20, chunkBytes: 2048 } } }),
    readStatus: async () => ({ cardId: 'lw-1', bootId: 'boot', projectHead: 'h' }),
    sendBridge: async (type, body) => { calls.push([type, body]); return reply[type](body); },
  });
  assert.equal(result.installed, 1);
  const begin = calls.find(([type, body]) => type === 'media-begin' && body.file);
  assert.equal(begin[1].file, `/positions/${shapeMap.sha256}.lwpos`);
  assert.equal(begin[1].sha256, shapeMap.sha256);
  assert.equal(begin[1].bytes, shapeMap.bytes.length);
  const chunks = calls.filter(([type]) => type === 'media-chunk').map(([, body]) => Buffer.from(body.data, 'base64'));
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(shapeMap.bytes), 'the card receives exactly the table bytes');
  assert.ok(calls.findIndex(([type]) => type === 'media-commit') < calls.findIndex(([type]) => type === 'media-read'));
  const wrong = { ...pkg, config: { ...pkg.config, shapeMap: { sha: 'f'.repeat(64), n: 6 } } };
  await assert.rejects(installRecordedMediaForRuntimePackage(wrong, { host: 'x', transport: 'bridge' }), /does not match the card configuration/);
});

test('a saved look whose default is a shape pattern plays natively, with its brightness on the zones', () => {
  const value = {
    projectId: 'p', projectName: 'P', strips, wiring, compiledWiring,
    standaloneController: {
      looks: [{ id: 'mix', label: 'Mix', defaultLook: { patternId: 'shape-ring-tide', brightness: 0.8 } }],
      playlist: [{ id: 'combo-mix', type: 'combo', lookId: 'mix', label: 'Mix', enabled: true }],
    },
  };
  const pkg = buildCardRuntimePackageFromProject(value);
  const look = pkg.config.looks.find(item => item.id === 'combo-mix');
  assert.equal(look.nativeRecipe.shape, 'ring-tide');
  assert.equal(look.zones[0].brightness, 0.8);
});
