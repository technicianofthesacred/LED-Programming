// Parity between the JS pattern pack (lightweaver/src/lib/patternPack.js, run by
// patterns.js compile/evalPixel) and the card's C++ port
// (src/LightweaverShapePatterns.cpp), plus the portable hash vectors.
//
//   node shape-pattern-parity.mjs            run the test
//   node shape-pattern-parity.mjs --bench    also print host timing (not ESP32)
//
// Pass: per pattern, max abs channel diff <= 8 AND >= 99.9% of pixels with every
// channel within 2. A pixel is one sample; its worst channel decides.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dirname;
const root = resolve(here, '..');
const lib = resolve(root, '../../lightweaver/src/lib');
const { compile, evalPixel } = await import(pathToFileURL(resolve(lib, 'patterns.js')).href);
const { PATTERN_PACK } = await import(pathToFileURL(resolve(lib, 'patternPack.js')).href);

const MAX_DIFF = 8;
const WITHIN = 2;
const MIN_WITHIN_FRACTION = 0.999;
const GRID = 24;
const TIMES = [0, 7.3, 61, 3600, 250000];
const BANDS = [0, 0.5, 1];
const PALETTES = [
  [[255, 59, 107], [255, 179, 71], [255, 243, 160], [76, 201, 240], [114, 9, 183]],
  [[11, 29, 58], [25, 181, 165], [244, 241, 222]],
];

const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-shape-parity-'));
const binary = resolve(temp, 'shape-pattern-parity');
const run = (args, input) => execFileSync(binary, args, { input, maxBuffer: 1 << 28, encoding: 'utf8' });

try {
  execFileSync('c++', [
    '-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(here, 'shape-pattern-parity.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });

  // ── 1. The C++ side's own checks (frame independent of sound, name table).
  process.stdout.write(run(['--selftest']));

  // ── 2. Pattern metadata: ids, @param names, defaults, ranges match the pack.
  const parseParams = code => [...code.matchAll(/^\/\/ @param (\w+)\s+float\s+(\S+)\s+(\S+)\s+(\S+)/gm)]
    .map(m => ({ name: m[1], def: Number(m[2]), min: Number(m[3]), max: Number(m[4]) }));
  const meta = run(['--meta']).trim().split('\n').map(line => line.split(' '));
  assert.equal(meta.length, PATTERN_PACK.length, 'pattern count');
  PATTERN_PACK.forEach((pattern, id) => {
    const row = meta[id];
    assert.equal(`shape-${row[0]}`, pattern.id, `C++ id ${id} is ${row[0]}, pack has ${pattern.id}`);
    const params = parseParams(pattern.code);
    assert.equal(params.length, (row.length - 1) / 4, `${pattern.id} param count`);
    params.forEach((param, index) => {
      const [name, def, min, max] = row.slice(1 + index * 4, 5 + index * 4);
      assert.equal(name, param.name, `${pattern.id} param ${index} name`);
      for (const [label, cpp, js] of [['default', def, param.def], ['min', min, param.min], ['max', max, param.max]]) {
        assert.ok(Math.abs(Number(cpp) - js) < 1e-6, `${pattern.id} ${param.name} ${label}: ${cpp} vs ${js}`);
      }
    });
  });

  // ── 3. Hash vectors. The first block is the exact table asserted by
  // patternPack.test.js (keep the two in step); the double entry points must
  // reproduce it, the float ones to 1e-6.
  const evalBuiltin = expression => {
    const { fn, error } = compile(`return [${expression}];`);
    assert.equal(error, null);
    return fn(0, 0, 0, 0, 0, 1, [{ r: 1, g: 1, b: 1 }], 0, 0, {}, 's', 0, 0, 0, 0)[0];
  };
  const HASH_VECTORS = [
    ['rand', [0], 0],
    ['rand', [1], 0.9670309601351619],
    ['rand', [0.5], 0.8754366040229797],
    ['rand', [-3.25], 0.8605854567140341],
    ['rand', [1234.567], 0.9971692806575447],
    ['rand', [3000000], 0.15663938666693866],
    ['noise', [0, 0], 0],
    ['noise', [0.5, 0], 0.21351787634193897],
    ['noise', [1.25, 2.75], 0.7714951440727873],
    ['noise', [-1.5, -0.25], 0.29993380428277305],
    ['noise', [37.1, -12.9], 0.4644496199174001],
    ['noise', [2, 0], 0.6726807311642915],
    ['fbm', [0.3, 0.7, 4], 0.49526818247729165],
    ['fbm', [1.25, 2.75, 2], 0.4569195335865288],
    ['fbm', [-4.2, 9.1, 3], 0.6542920189371854],
    ['fbm', [0.3, 0.7, 9], 0.49526818247729165],
  ];
  const lines = [];
  const expected = [];
  const tolerance = [];
  const add = (op, args, want, tol) => { lines.push(`${op} ${args.join(' ')}`); expected.push(want); tolerance.push(tol); };
  for (const [kind, args, want] of HASH_VECTORS) {
    add(kind === 'rand' ? 'rand' : `${kind}d`, args, want, 1e-12);  // double path (hrand is double in, double out)
    if (kind !== 'rand') add(kind, args, want, 1e-6);                  // float path
  }
  // Random sweeps: lowbias32 bit-exact (through hrand's value), noise to 1e-6
  // on float-representable inputs, double path to 1e-12.
  let seedState = 12345;
  const next = () => { seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0; return seedState / 4294967296; };
  const lowCases = [];
  for (let i = 0; i < 1500; i++) {
    const seed = (next() - 0.5) * (i % 3 === 0 ? 4e6 : i % 3 === 1 ? 200 : 4e3);
    const bits = Math.round(seed * 1024) | 0;
    lowCases.push([bits >>> 0, evalBuiltin(`hrand(${seed})`) * 4294967296]);
    lines.push(`low ${bits >>> 0}`); expected.push(lowCases.at(-1)[1]); tolerance.push(0);
    lines.push(`rand ${seed}`); expected.push(evalBuiltin(`hrand(${seed})`)); tolerance.push(0);
  }
  for (let i = 0; i < 1500; i++) {
    const x = (next() - 0.5) * 80, y = (next() - 0.5) * 80;
    const fx = Math.fround(x), fy = Math.fround(y);
    const oct = 1 + (i % 4);
    add('noise', [fx, fy], evalBuiltin(`hnoise(${fx}, ${fy})`), 1e-6);
    add('fbm', [fx, fy, oct], evalBuiltin(`hfbm(${fx}, ${fy}, ${oct})`), 2e-6);
    add('noised', [x, y], evalBuiltin(`hnoise(${x}, ${y})`), 1e-12);
    add('fbmd', [x, y, oct], evalBuiltin(`hfbm(${x}, ${y}, ${oct})`), 1e-12);
  }
  const hashOut = run(['--hash'], `${lines.join('\n')}\n`).trim().split('\n').map(Number);
  assert.equal(hashOut.length, lines.length);
  let worstHash = 0;
  hashOut.forEach((value, i) => {
    const diff = Math.abs(value - expected[i]);
    worstHash = Math.max(worstHash, tolerance[i] > 0 ? diff / tolerance[i] : diff);
    assert.ok(diff <= tolerance[i], `hash mismatch for "${lines[i]}": C++ ${value}, JS ${expected[i]}, diff ${diff}`);
  });
  console.log(`hash: ${hashOut.length} checks (${HASH_VECTORS.length} fixed vectors, bit-exact lowbias32 sweep) passed`);

  // ── 4. Pixel parity.
  const quantise = i => Math.floor(i / 23 * 65535 + 0.5);
  const grid = [];
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) grid.push([quantise(i) / 65535, quantise(j) / 65535]);

  const rows = [];
  let allPass = true;
  PATTERN_PACK.forEach((pattern, id) => {
    const { fn, error } = compile(pattern.code);
    assert.equal(error, null, pattern.id);
    const params = parseParams(pattern.code);
    const sets = [
      params.map(p => p.def),
      params.map(p => p.min),
      params.map(p => p.max),
      params.map((p, k) => (k % 2 === 0 ? p.min : p.max)),
      params.map((p, k) => (k % 2 === 0 ? p.max : p.min)),
    ];
    const cases = [];
    for (const t of TIMES) for (const bands of BANDS) for (const set of sets) PALETTES.forEach((rgb, pal) => cases.push({ t, bands, set, pal, rgb }));
    const input = cases.map(c => [id, c.t, c.bands, c.bands, c.bands, ...c.set, c.rgb.length, ...c.rgb.flat()].join(' ')).join('\n');
    const out = run(['--cases'], `${input}\n`).trim().split('\n');
    assert.equal(out.length, cases.length);

    let samples = 0, within = 0, max = 0, worst = '';
    const perTime = new Map();
    cases.forEach((c, n) => {
      const hex = out[n];
      const palette = c.rgb.map(([r, g, b]) => ({ r: r / 255, g: g / 255, b: b / 255 }));
      const paramObject = Object.fromEntries(params.map((p, k) => [p.name, c.set[k]]));
      grid.forEach(([x, y], k) => {
        const js = evalPixel(fn, 0, x, y, c.t, 0, 1, palette, 0, 0, paramObject, 's', 0, c.bands, c.bands, c.bands);
        let worstChannel = 0;
        [js.r, js.g, js.b].forEach((value, ch) => {
          const diff = Math.abs(parseInt(hex.slice(k * 6 + ch * 2, k * 6 + ch * 2 + 2), 16) - value);
          if (diff > worstChannel) worstChannel = diff;
        });
        samples++;
        if (worstChannel <= WITHIN) within++;
        const bucket = perTime.get(c.t) ?? { max: 0, n: 0, ok: 0 };
        bucket.n++; if (worstChannel <= WITHIN) bucket.ok++; bucket.max = Math.max(bucket.max, worstChannel);
        perTime.set(c.t, bucket);
        if (worstChannel > max) {
          max = worstChannel;
          worst = `t=${c.t} bands=${c.bands} params=[${c.set}] pal=${c.pal} px=(${x.toFixed(3)},${y.toFixed(3)}) js=${js.r},${js.g},${js.b}`;
        }
      });
    });
    const fraction = within / samples;
    const pass = max <= MAX_DIFF && fraction >= MIN_WITHIN_FRACTION;
    allPass &&= pass;
    rows.push({ name: pattern.id, samples, max, pct: (fraction * 100).toFixed(3), pass, worst, perTime });
  });

  console.log(`\n${'pattern'.padEnd(26)}${'samples'.padStart(9)}${'max diff'.padStart(10)}${'% within 2'.padStart(12)}  result`);
  for (const row of rows) {
    console.log(`${row.name.padEnd(26)}${String(row.samples).padStart(9)}${String(row.max).padStart(10)}${row.pct.padStart(12)}  ${row.pass ? 'pass' : 'FAIL'}`);
  }
  console.log('\nworst sample, and max diff at each time (t=250000 is the large-t check):');
  for (const row of rows) {
    const times = [...row.perTime].map(([t, b]) => `t=${t}:${b.max}`).join(' ');
    console.log(`  ${row.name.padEnd(24)} ${times}   worst: ${row.worst}`);
  }
  const failed = rows.filter(r => !r.pass).length;
  console.log(`\n${rows.length - failed} of ${rows.length} patterns pass (max diff <= ${MAX_DIFF}, >= ${MIN_WITHIN_FRACTION * 100}% within ${WITHIN})`);
  assert.ok(allPass, `${failed} pattern(s) outside tolerance`);

  if (process.argv.includes('--bench')) {
    console.log('\nhost micro-benchmark: 1500 pixels x 300 frames (this machine, NOT the ESP32-S3)');
    process.stdout.write(run(['--bench']));
  }
  console.log('shape pattern parity tests passed');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
