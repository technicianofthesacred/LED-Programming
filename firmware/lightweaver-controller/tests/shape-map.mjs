// Position table for shape patterns (F2): the card's LWPOS1 reader against the
// Studio writer's bytes, the segment-reversal helper, status names, and the
// source wiring (media kinds, config key, status field, loader service).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const here = import.meta.dirname;
const root = resolve(here, '..');
const read = (name) => readFileSync(resolve(root, 'src', name), 'utf8');
const media = read('LightweaverMedia.cpp');
const storage = read('LightweaverStorage.cpp');
const main = read('main.cpp');
const web = read('LightweaverWeb.cpp');
const code = (source) => source.replace(/\/\/[^\n]*/g, '');

const { buildShapeMap } = await import(resolve(root, '../../lightweaver/src/lib/cardShapeMap.js'));
const { compileWiring } = await import(resolve(root, '../../lightweaver/src/lib/wiringCompiler.js'));
const { makeDefaultWiring } = await import(resolve(root, '../../lightweaver/src/lib/wiringModel.js'));

const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-shape-map-'));
try {
  const binary = resolve(temp, 'shape-map');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(here, 'shape-map.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });

  // The Studio writer's bytes are what the card reader accepts: five lights on
  // a horizontal strip run x 0..1 at y 0 in wire order.
  const strips = [{ id: 'a', name: 'a', pixels: Array.from({ length: 5 }, (_, i) => ({ x: i * 10, y: 0 })) }];
  const compiledWiring = compileWiring({ wiring: makeDefaultWiring(strips), strips });
  assert.equal(compiledWiring.ok, true);
  const map = await buildShapeMap({ strips, compiledWiring });
  const file = resolve(temp, 'table.lwpos');
  writeFileSync(file, map.bytes);
  const [count, x0, y0, x1, y1] = execFileSync(binary, [file], { encoding: 'utf8' }).trim().split(' ').map(Number);
  assert.equal(count, 5);
  assert.ok(Math.abs(x0 - 0) < 1e-3 && Math.abs(x1 - 1) < 1e-3 && Math.abs(y0) < 1e-3 && Math.abs(y1) < 1e-3, 'card decodes the Studio table');
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// --- Source wiring -----------------------------------------------------------
// One walk of the reversed segments, shared.
assert.match(storage, /lightweaver::forEachReversedSegment\(config,/, 'journey mapping uses the shared helper');
assert.match(web, /lightweaver::forEachReversedSegment\(cfg,/, 'journey readback uses the shared helper');
assert.doesNotMatch(code(storage), /segmentStart \+= segment\.count/, 'no private copy of the segment walk in storage');

// Media: second kind, size bounds, budget scan, eviction guard.
assert.match(media, /file == String\("\/positions\/"\) \+ hash \+ "\.lwpos"/);
assert.match(media, /lwMediaBytesValid\(mediaKind\(file\), bytes, LW_SEQUENCE_MEDIA_MAX_BYTES\)/);
assert.match(media, /for \(const char\* folderPath : \{"\/sequences", "\/positions"\}\)/, 'the budget scan counts both folders');
assert.match(media, /validPositionsHeader/);
assert.match(media, /lightweaverShapeMapFileCommitted\(completed\.hash\.c_str\(\)\)/);
assert.match(main, /file == String\("\/positions\/"\) \+ runtimeConfig\.shapeMapSha \+ "\.lwpos"/,
  'the table the running config names is not evictable');

// Config key: parsed leniently, validated strictly, optional.
assert.match(storage, /doc\["shapeMap"\]\.as<JsonObjectConst>\(\)/);
assert.match(storage, /validateShapeMapStrict\(doc, totalPixels, message\)/);
assert.match(storage, /count\.as<uint32_t>\(\) != totalPixels/, 'n must equal the pixel total');

// Loader: once per loop, PSRAM only, hash checked, never frees a good table first.
assert.match(main, /lightweaverShapeMapService\(runtimeConfig\);/);
assert.match(media, /ps_malloc\(sizeof\(lightweaver::ShapePixel\) \* total\)/);
assert.match(media, /hash != config\.shapeMapSha/);
assert.match(media, /lightweaver::shapeMapToLogical\(pixels,/);

// Status.
assert.match(storage, /doc\["shapeMap"\] = lightweaver::shapeMapStatusName\(/);
assert.match(storage, /doc\["shapeRenderMicros"\]/);

console.log('shape-map tests passed');
