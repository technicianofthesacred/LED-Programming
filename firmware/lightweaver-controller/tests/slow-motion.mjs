import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-slow-motion-'));
try {
  const binary = resolve(temp, 'slow-motion');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(import.meta.dirname, 'host-stubs'),
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverPatterns.cpp'),
    resolve(root, 'src/LightweaverColorJourney.cpp'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(import.meta.dirname, 'slow-motion.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// The per-zone clock keeps the sub-millisecond remainder of every step, so a
// slow Speed runs at its full rate instead of losing most of it to truncation.
const main = readFileSync(resolve(root, 'src/main.cpp'), 'utf8');
assert.match(main, /uint32_t remainderQ10 = 0;/);
assert.match(main, /const uint64_t advanceQ10 = static_cast<uint64_t>\(elapsed\) \* speedQ10 \+ clock\.remainderQ10;/);
assert.match(main, /clock\.remainderQ10 = static_cast<uint32_t>\(advanceQ10 & 1023U\);/);

console.log('slow-motion tests passed');
