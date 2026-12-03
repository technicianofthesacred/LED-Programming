import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  compileShapeNativeRecipe,
  isShapePatternId,
  normalizeShapeNativeRecipe,
  projectUsesShapePattern,
  resolveShapeMapForProject,
  runtimeConfigUsesShape,
  shapeMapMediaAsset,
  shapeMapRef,
  shapePatternParams,
} from './shapePatternNative.js';
import { PATTERN_PACK } from './patternPack.js';
import { normalizeCardRuntimeConfig } from './cardRuntimeContract.js';

const firmware = resolve(import.meta.dirname, '../../../firmware/lightweaver-controller/src');
const read = name => readFileSync(resolve(firmware, name), 'utf8');

// The host cannot build the ArduinoJson parser (see shape-recipe-render.mjs), so
// the contract is pinned against its source: the same table, ranges and fields.
test('every pack pattern compiles to exactly what the card table and parseShape accept', () => {
  const table = [...read('LightweaverShapePatterns.cpp').matchAll(
    /^\s*\{"([a-z-]+)", \{"(\w+)", "(\w+)"\}, \{([\d.f, ]+)\}, \{([\d.f, ]+)\}, \{([\d.f, ]+)\}\},$/gm)]
    .map(match => ({
      name: match[1], params: [match[2], match[3]],
      def: match[4].split(',').map(parseFloat), min: match[5].split(',').map(parseFloat), max: match[6].split(',').map(parseFloat),
    }));
  assert.equal(table.length, PATTERN_PACK.length);
  for (const pattern of PATTERN_PACK) {
    const row = table.find(entry => `shape-${entry.name}` === pattern.id);
    assert.ok(row, `${pattern.id} is in the card table`);
    const recipe = compileShapeNativeRecipe({ id: 'look-1', patternId: pattern.id });
    assert.equal(recipe.shape, row.name);
    assert.deepEqual(shapePatternParams(pattern.id).map(param => param.name), row.params, 'params ordered as the card orders them');
    assert.deepEqual(recipe.params, row.def, 'defaults are the card defaults');
    shapePatternParams(pattern.id).forEach((param, index) => {
      assert.ok(Math.abs(param.min - row.min[index]) < 1e-6 && Math.abs(param.max - row.max[index]) < 1e-6, `${pattern.id} range`);
    });
  }
  const parser = read('LightweaverRecipe.cpp');
  const fields = parser.match(/fieldIsOneOf\(field\.key\(\)\.c_str\(\), \{("version", "kind", "id", "shape", "params", "palette")\}\)/);
  assert.ok(fields, 'parseShape reads exactly version, kind, id, shape, params, palette');
  const recipe = compileShapeNativeRecipe({ id: 'look-1', patternId: 'shape-petal-bloom' });
  assert.deepEqual(Object.keys(recipe).sort(), ['id', 'kind', 'palette', 'params', 'shape', 'version']);
  assert.match(read('LightweaverRecipe.h'), /LW_RECIPE_MIN_PALETTE_COLORS = 2;/);
  assert.match(read('LightweaverRecipe.h'), /LW_RECIPE_MAX_PALETTE_COLORS = 8;/);
});

test('params clamp into the pattern range (the card refuses out-of-range, never clamps) and palette is 2..8 lowercase hex', () => {
  const recipe = compileShapeNativeRecipe({
    id: 'a', patternId: 'shape-petal-bloom', params: { petals: 99, softness: -4 },
    palette: ['#FFAA00', 'nope', '#00ff00', '#112233', '#445566', '#778899', '#aabbcc', '#ddeeff', '#000000', '#111111'],
  });
  assert.deepEqual(recipe.params, [12, 0.1]);
  assert.equal(recipe.palette.length, 8);
  assert.equal(recipe.palette[0], '#ffaa00');
  assert.ok(recipe.palette.every(color => /^#[0-9a-f]{6}$/.test(color)));
  assert.equal(compileShapeNativeRecipe({ id: 'a', patternId: 'shape-petal-bloom', palette: ['#ffffff'] }).palette.length >= 2, true, 'too few colours fall back');
  assert.deepEqual(normalizeShapeNativeRecipe(recipe), recipe);
  assert.throws(() => compileShapeNativeRecipe({ id: 'a', patternId: 'aurora' }), /not a shape pattern/);
  assert.throws(() => compileShapeNativeRecipe({ id: 'Bad Id', patternId: 'shape-fireflies' }), /id of 1 to 64/);
});

test('normalizeShapeNativeRecipe refuses what the card would refuse', () => {
  const good = compileShapeNativeRecipe({ id: 'ok', patternId: 'shape-rain-on-water' });
  assert.throws(() => normalizeShapeNativeRecipe({ ...good, shape: 'plaid' }), /does not play/);
  assert.throws(() => normalizeShapeNativeRecipe({ ...good, params: [99, 0.04] }), /outside/);
  assert.throws(() => normalizeShapeNativeRecipe({ ...good, params: [6, 0.04, 1] }), /at most 2/);
  assert.throws(() => normalizeShapeNativeRecipe({ ...good, layers: [] }), /field the card does not read/);
  assert.throws(() => normalizeShapeNativeRecipe({ ...good, palette: ['#fff'] }), /2 to 8/);
});

test('contract: a shape look and root shapeMap pass the runtime config normaliser; a wrong count is refused', () => {
  const recipe = compileShapeNativeRecipe({ id: 'bloom', patternId: 'shape-petal-bloom' });
  const base = {
    led: { pixels: 4, outputs: [{ id: 'out1', pin: 16, pixels: 4 }] },
    looks: [{ id: 'bloom', label: 'Bloom', mode: 'procedural', preset: 'bloom', nativeRecipe: recipe }],
    zones: [{ id: 'full-piece', label: 'Full', patternId: 'aurora', ranges: [{ start: 0, count: 4 }] }],
  };
  const sha = 'a'.repeat(64);
  const config = normalizeCardRuntimeConfig({ ...base, shapeMap: { sha, n: 4 } });
  assert.deepEqual(config.shapeMap, { sha, n: 4 });
  assert.equal(config.looks[0].nativeRecipe.kind, 'shape');
  assert.equal(runtimeConfigUsesShape(config), true);
  assert.throws(() => normalizeCardRuntimeConfig({ ...base, shapeMap: { sha, n: 5 } }), /shapeMap/);
  assert.equal('shapeMap' in normalizeCardRuntimeConfig({ ...base, looks: [{ id: 'x', label: 'x', preset: 'aurora' }], shapeMap: { sha, n: 4 } }), false, 'no shape look, no map');
});

test('shape map reference, media asset and project detection', async () => {
  const bytes = new Uint8Array(40);
  const map = { sha256: 'b'.repeat(64), count: 2, bytes };
  assert.deepEqual(shapeMapRef(map), { sha: 'b'.repeat(64), n: 2 });
  assert.equal(shapeMapRef({ sha256: 'zz', count: 2 }), null);
  const asset = shapeMapMediaAsset(map);
  assert.equal(asset.file, `/positions/${'b'.repeat(64)}.lwpos`);
  assert.equal(asset.kind, 'positions');
  assert.equal(asset.byteLength, 40);
  assert.equal(isShapePatternId('shape-fireflies'), true);
  assert.equal(isShapePatternId('fire'), false);
  assert.equal(projectUsesShapePattern({ playlist: [{ patternId: 'shape-aurora-veil' }] }), true);
  assert.equal(projectUsesShapePattern({ playlist: [{ patternId: 'shape-aurora-veil', enabled: false }] }), false);
  assert.equal(projectUsesShapePattern({ defaultLook: { patternId: 'shape-ring-tide' } }), true);
  assert.equal(projectUsesShapePattern({ playlist: [{ patternId: 'fire' }] }), false);
  let built = 0;
  const build = async () => { built += 1; return { sha256: 'c'.repeat(64), count: 3, bytes: new Uint8Array(44) }; };
  assert.equal(await resolveShapeMapForProject({ standaloneController: { playlist: [{ patternId: 'fire' }] }, strips: [{}], compiledWiring: { ok: true } }, { build }), null);
  assert.equal(built, 0, 'no table is built when no look needs one');
  assert.equal(await resolveShapeMapForProject({ standaloneController: { playlist: [{ patternId: 'shape-fireflies' }] }, strips: [], compiledWiring: null }, { build }), null, 'no layout, no table');
  const resolved = await resolveShapeMapForProject({ standaloneController: { playlist: [{ patternId: 'shape-fireflies' }] }, strips: [{}], compiledWiring: { ok: true } }, { build });
  assert.equal(resolved.count, 3);
});
