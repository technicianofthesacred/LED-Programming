// F3: the shape recipe kind. The renderer runs on a host (stubs for FastLED and
// Arduino); the JSON parser needs ArduinoJson, which only the PlatformIO native
// test (test/test_recipe) can build, so its contract is pinned here by source.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const here = import.meta.dirname;
const root = resolve(here, '..');
const read = (name) => readFileSync(resolve(root, name), 'utf8');

const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-shape-recipe-'));
try {
  const binary = resolve(temp, 'shape-recipe-render');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(here, 'host-stubs'),
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverPatterns.cpp'),
    resolve(root, 'src/LightweaverColorJourney.cpp'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(here, 'shape-recipe-render.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// --- Parser and readback, pinned by source ----------------------------------
const recipe = read('src/LightweaverRecipe.cpp');
const header = read('src/LightweaverRecipe.h');
assert.match(header, /enum class NativeRecipeKind : uint8_t \{\s*Layered,\s*ColorJourney,\s*Shape,\s*\};/);
assert.match(header, /ShapeRecipe shape;\s*\};/, 'the shape recipe lives inside the existing union');
assert.match(recipe, /std::strcmp\(kind, "shape"\) == 0\) isShape = true/);
assert.match(recipe, /\{"version", "kind", "id", "shape", "params", "palette"\}/, 'only the documented fields');
assert.match(recipe, /shapePatternIdFromName\(object\["shape"\]\.as<const char\*>\(\)\)/);
assert.match(recipe, /number < shapePatternParamMin\(shapeId, index\)/, 'params outside the pattern range are refused');
assert.match(recipe, /destination\["kind"\] = "shape";/, 'a shape look reads back');
assert.equal((recipe.match(/must contain 2 to 8 colors/g) || []).length, 1, 'one palette parser for every kind');

// --- Wiring ------------------------------------------------------------------
const patterns = read('src/LightweaverPatterns.cpp');
assert.match(patterns, /recipe\.kind == lightweaver::NativeRecipeKind::Shape\) \{\s*return renderShapeRecipe\(/);
assert.match(patterns, /lightweaver::shapePrepare\(recipe\.shape\.shapeId, static_cast<double>\(clockMs\) \/ 1000\.0/,
  'time comes from the per-zone pattern clock, in seconds, as a double');
assert.match(patterns, /map\[globalStart \+ pixel\]/, 'the table is indexed by logical pixel');
assert.match(patterns, /lightweaver::shapeRenderStatsRecord\(micros\(\) - startedUs\)/);
for (const file of ['src/LightweaverStorage.cpp', 'src/main.cpp']) {
  assert.match(read(file), /doc\["capabilities"\]\["shapePatterns"\] = LW_SHAPE_PATTERNS_VERSION;/, `${file} reports shapePatterns`);
}
assert.match(read('src/LightweaverZoneSymmetry.h'), /LW_SHAPE_PATTERNS_VERSION = 1;/);
assert.match(read('platformio.ini'), /\+<LightweaverShapePatterns\.cpp>/, 'the native recipe test links the shape catalogue');
assert.match(read('test/test_recipe/test_main.cpp'), /RUN_TEST\(test_parses_shape_recipe_and_reads_it_back\)/);

console.log('shape-recipe-render tests passed');
