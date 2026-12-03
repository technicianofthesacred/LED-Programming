import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, evalPixel } from './patterns.js';
import { parseParamsFromCode } from './patternParams.js';
import { PATTERNS as LIBRARY } from './patterns-library.js';
import { PATTERN_PACK, PATTERN_PACK_ID } from './patternPack.js';
import {
  getPatternById,
  isBuiltInPattern,
  listBuiltInPatterns,
  listPatterns,
} from './patternRegistry.js';

const PALETTES = {
  warm: [{ r: 1, g: 0.8, b: 0.4 }, { r: 0.9, g: 0.3, b: 0.4 }, { r: 0.5, g: 0.2, b: 0.7 }],
  cool: [{ r: 0.1, g: 0.4, b: 0.9 }, { r: 0.2, g: 0.8, b: 0.8 }, { r: 0.6, g: 0.3, b: 0.9 }],
};
const BAND_FOR = { lows: 'bass', mids: 'mid', highs: 'hi' };
const BAND_NAMES = ['bass', 'mid', 'hi'];
const TIMES = [0.5, 7, 31, 123.4];

function compiled(pattern) {
  const { fn, error } = compile(pattern.code);
  assert.equal(error, null, `${pattern.id} compiles`);
  return {
    fn,
    params: Object.fromEntries(parseParamsFromCode(pattern.code).map(p => [p.name, p.value])),
  };
}

// A sunflower spread of points: a "circular sample" of the piece.
function samplePoints(count) {
  return Array.from({ length: count }, (_, i) => {
    const angle = i * 2.399963;
    const radius = 0.5 * Math.sqrt((i + 0.5) / count);
    return { x: 0.5 + radius * Math.cos(angle), y: 0.5 + radius * Math.sin(angle) };
  });
}

function frame(pattern, { t, bass = 0, mid = 0, hi = 0, palette = PALETTES.warm, points = samplePoints(200), params }) {
  const { fn, params: defaults } = compiled(pattern);
  return points.map((point, index) => evalPixel(
    fn, index, point.x, point.y, t, (t / 65.536) % 1, points.length, palette, 0, 0,
    params || defaults, 's', 0, bass, mid, hi,
  ));
}

function meanBrightness(pixels) {
  return pixels.reduce((sum, c) => sum + Math.max(c.r, c.g, c.b) / 255, 0) / pixels.length;
}

function meanAbsDiff(a, b) {
  let sum = 0;
  a.forEach((c, i) => { sum += Math.abs(c.r - b[i].r) + Math.abs(c.g - b[i].g) + Math.abs(c.b - b[i].b); });
  return sum / (a.length * 3);
}

function stripComments(code) {
  return code.replace(/\/\/[^\n]*/g, '');
}

test('the pack is ten frozen patterns in the library entry shape', () => {
  assert.equal(PATTERN_PACK.length, 10);
  assert.ok(Object.isFrozen(PATTERN_PACK));
  for (const pattern of PATTERN_PACK) {
    assert.ok(Object.isFrozen(pattern), `${pattern.id} frozen`);
    assert.match(pattern.id, /^shape-[a-z-]+$/);
    for (const key of ['name', 'desc', 'preview', 'code']) {
      assert.equal(typeof pattern[key], 'string', `${pattern.id}.${key}`);
      assert.ok(pattern[key].length > 3, `${pattern.id}.${key} is filled in`);
    }
    assert.match(pattern.preview, /gradient/);
    assert.equal(pattern.pack, PATTERN_PACK_ID);
    assert.ok(Object.hasOwn(BAND_FOR, pattern.listens), `${pattern.id} listens to lows, mids or highs`);
    const params = parseParamsFromCode(pattern.code);
    assert.ok(params.length >= 1 && params.length <= 3, `${pattern.id} has 1-3 knobs`);
  }
});

test('ids are unique and never collide with the library or its names', () => {
  const ids = PATTERN_PACK.map(p => p.id);
  assert.equal(new Set(ids).size, ids.length);
  const names = PATTERN_PACK.map(p => p.name);
  assert.equal(new Set(names).size, names.length);
  const libraryIds = new Set(LIBRARY.map(p => p.id));
  const libraryNames = new Set(LIBRARY.map(p => p.name));
  for (const pattern of PATTERN_PACK) {
    assert.ok(!libraryIds.has(pattern.id), `${pattern.id} is new`);
    assert.ok(!libraryNames.has(pattern.name), `${pattern.name} is a new name`);
  }
});

test('the registry lists the pack after the library and treats it as built in', () => {
  const builtIns = listBuiltInPatterns();
  assert.equal(builtIns.length, LIBRARY.length + PATTERN_PACK.length);
  assert.deepEqual(builtIns.slice(0, LIBRARY.length).map(p => p.id), LIBRARY.map(p => p.id));
  assert.deepEqual(builtIns.slice(LIBRARY.length).map(p => p.id), PATTERN_PACK.map(p => p.id));
  const listed = new Set(listPatterns().map(p => p.id));
  for (const pattern of PATTERN_PACK) {
    assert.ok(listed.has(pattern.id), `${pattern.id} is in listPatterns`);
    assert.equal(getPatternById(pattern.id).code, pattern.code);
    assert.equal(isBuiltInPattern(pattern.id), true);
  }
  assert.equal(isBuiltInPattern('shape-not-real'), false);
});

test('every pattern compiles and returns finite 0-255 integers across the piece and time', () => {
  for (const pattern of PATTERN_PACK) {
    const { fn, params } = compiled(pattern);
    const points = samplePoints(200);
    for (const t of TIMES) {
      for (const sound of [0, 0.5, 1]) {
        points.forEach((point, index) => {
          // Direct call first: evalPixel would turn a thrown error into dim red.
          const raw = fn(
            index, point.x, point.y, t, 0, 200, PALETTES.cool, 0, 0, params, 's', 0,
            sound, sound, sound, 0, 0, 1, 0, null, false,
          );
          assert.ok(raw && typeof raw === 'object', `${pattern.id} returns a colour`);
          for (const channel of ['r', 'g', 'b']) {
            assert.ok(Number.isFinite(raw[channel]), `${pattern.id} ${channel} finite at t=${t}`);
          }
          const c = evalPixel(fn, index, point.x, point.y, t, 0, 200, PALETTES.cool, 0, 0, params, 's', 0, sound, sound, sound);
          for (const channel of ['r', 'g', 'b']) {
            assert.ok(Number.isInteger(c[channel]) && c[channel] >= 0 && c[channel] <= 255,
              `${pattern.id} ${channel}=${c[channel]} at t=${t}`);
          }
        });
      }
    }
  }
});

test('every knob stays finite across its whole range', () => {
  for (const pattern of PATTERN_PACK) {
    const { fn } = compiled(pattern);
    const knobs = parseParamsFromCode(pattern.code);
    for (const extreme of ['min', 'max']) {
      const params = Object.fromEntries(knobs.map(k => [k.name, k[extreme]]));
      samplePoints(80).forEach((point, index) => {
        const raw = fn(index, point.x, point.y, 12, 0, 80, PALETTES.warm, 0, 0, params, 's', 0, 1, 1, 1, 0, 0, 1, 0, null, false);
        for (const channel of ['r', 'g', 'b']) {
          assert.ok(Number.isFinite(raw[channel]), `${pattern.id} ${extreme} ${channel}`);
        }
      });
    }
  }
});

test('in silence each pattern is a calm full picture, never dark', () => {
  for (const pattern of PATTERN_PACK) {
    for (const [name, palette] of Object.entries(PALETTES)) {
      for (const t of TIMES) {
        const mean = meanBrightness(frame(pattern, { t, palette }));
        assert.ok(mean >= 0.12, `${pattern.id} (${name} palette, t=${t}) mean brightness ${mean.toFixed(3)} is above the floor`);
        assert.ok(mean <= 0.7, `${pattern.id} (${name} palette, t=${t}) mean brightness ${mean.toFixed(3)} is soft`);
      }
    }
  }
});

test('the band a pattern listens to changes the picture; the others change nothing', () => {
  for (const pattern of PATTERN_PACK) {
    const own = BAND_FOR[pattern.listens];
    const quiet = frame(pattern, { t: 10 });
    const loud = frame(pattern, { t: 10, [own]: 1 });
    const change = meanAbsDiff(quiet, loud);
    assert.ok(change > 2, `${pattern.id} reacts to ${own}: mean change ${change.toFixed(2)} of 255`);
    if (pattern.id === 'shape-rain-on-water') continue; // rain answers to the loudest of the three
    for (const other of BAND_NAMES.filter(name => name !== own)) {
      assert.equal(meanAbsDiff(quiet, frame(pattern, { t: 10, [other]: 1 })), 0, `${pattern.id} ignores ${other}`);
    }
  }
});

test('rain answers to every band through the loudest one', () => {
  const rain = PATTERN_PACK.find(p => p.id === 'shape-rain-on-water');
  const quiet = frame(rain, { t: 10 });
  for (const band of BAND_NAMES) {
    assert.ok(meanAbsDiff(quiet, frame(rain, { t: 10, [band]: 1 })) > 2, `rain hears ${band}`);
  }
});

test('frames are deterministic: same inputs, same output, on a fresh compile', () => {
  for (const pattern of PATTERN_PACK) {
    const input = { t: 42.5, bass: 0.3, mid: 0.6, hi: 0.2 };
    assert.deepEqual(frame(pattern, input), frame(pattern, input), pattern.id);
  }
});

test('the source is portable: no Math.random, clock, allocation, long loops or deep fbm', () => {
  for (const pattern of PATTERN_PACK) {
    const code = stripComments(pattern.code);
    assert.ok(!/\bMath\b/.test(code), `${pattern.id} uses no Math.*`);
    assert.ok(!/\b(Date|performance|setTimeout|setInterval|requestAnimationFrame)\b/.test(code), `${pattern.id} reads no clock`);
    assert.ok(!/\bnew\b/.test(code), `${pattern.id} allocates nothing`);
    assert.ok(!/(?:=|\(|,|return)\s*\[/.test(code), `${pattern.id} builds no arrays`);
    assert.ok(!/\b(while|do)\b/.test(code), `${pattern.id} has no open-ended loops`);
    for (const match of code.matchAll(/for\s*\(\s*let\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*(\d+)\s*;/g)) {
      assert.ok(Number(match[1]) <= 32, `${pattern.id} loops at most 32 times`);
    }
    for (const match of code.matchAll(/\bfbm\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
      const args = match[1].split(',');
      const octaves = Number(args[args.length - 1]);
      assert.ok(args.length === 3 && octaves >= 1 && octaves <= 3, `${pattern.id} fbm uses 1-3 octaves: fbm(${match[1]})`);
    }
  }
});

test('sound never reaches a time term: no statement mixes t with a sound value', () => {
  // The rule is "sound changes how much, never how fast". A black-box frame
  // test cannot prove a negative about speed, so it is enforced on the source:
  // a name is "sound" if it is bass/mid/hi or was computed from one, and no
  // single statement may contain both a sound name and `t` / `time`. Time
  // phases are computed in their own statements; sound scales them afterwards.
  for (const pattern of PATTERN_PACK) {
    const statements = stripComments(pattern.code)
      .split(/;|\n/)
      .map(s => s.trim())
      .filter(Boolean);
    const sound = new Set(BAND_NAMES);
    const mentionsSound = text => [...sound].some(name => new RegExp(`\\b${name}\\b`).test(text));
    for (const statement of statements) {
      const timed = /\b(t|time)\b/.test(statement);
      assert.ok(!(timed && mentionsSound(statement)),
        `${pattern.id}: statement mixes time and sound: ${statement}`);
      const declared = statement.match(/^(?:const|let)\s+(\w+)\s*=\s*([\s\S]*)$/)
        || statement.match(/^(\w+)\s*\+=\s*([\s\S]*)$/);
      if (declared && mentionsSound(declared[2])) sound.add(declared[1]);
    }
    // The pattern has to use sound at all, or the check above proves nothing.
    assert.ok(sound.size > BAND_NAMES.length, `${pattern.id} derives values from sound`);
  }
});

test('Kaleido Flow mirrors every other wedge: both sides of a wedge edge match', () => {
  const kaleido = PATTERN_PACK.find(p => p.id === 'shape-kaleido-flow');
  const { fn, params } = compiled(kaleido);
  const folds = 6;
  const wedge = (Math.PI * 2) / folds;
  const colorAt = (angle, radius) => evalPixel(
    fn, 0, 0.5 + radius * Math.cos(angle), 0.5 + radius * Math.sin(angle), 9, 0, 100,
    PALETTES.warm, 0, 0, { ...params, folds }, 's', 0, 0, 0, 0,
  );
  for (const edge of [1, 2, 3]) {
    const boundary = -Math.PI + edge * wedge;
    for (const offset of [0.1, 0.35, 0.6]) {
      for (const radius of [0.12, 0.3, 0.45]) {
        const left = colorAt(boundary - offset * wedge, radius);
        const right = colorAt(boundary + offset * wedge, radius);
        assert.ok(meanAbsDiff([left], [right]) <= 1.01, `wedge edge ${edge} offset ${offset} radius ${radius}`);
      }
    }
  }
});

test('Fireflies wake about eight lights in silence and all of them at full highs', () => {
  const code = stripComments(PATTERN_PACK.find(p => p.id === 'shape-fireflies').code);
  const limit = code.match(/awakeLimit\s*=\s*([\d.]+)\s*\+\s*hi\s*\*\s*([\d.]+)/);
  const rank = code.match(/rank\s*=\s*fract\(\s*i\s*\*\s*([\d.]+)\s*\+\s*([\d.]+)\s*\)/);
  const loop = code.match(/for\s*\(\s*let i = 0; i < (\d+);/);
  assert.ok(limit && rank && loop, 'firefly wake rule is in the source');
  const count = Number(loop[1]);
  assert.ok(count <= 24);
  const awake = hi => Array.from({ length: count }, (_, i) => {
    const r = (i * Number(rank[1]) + Number(rank[2])) % 1;
    return Math.min(1, Math.max(0, (Number(limit[1]) + hi * Number(limit[2]) - r) * 12));
  }).filter(a => a > 0).length;
  assert.ok(awake(0) >= 7 && awake(0) <= 9, `about eight awake in silence, got ${awake(0)}`);
  assert.equal(awake(1), count);
  assert.ok(awake(0.5) > awake(0) && awake(0.5) < count);
});

// ── Card-portable hash ─────────────────────────────────────────────────────

test('pack sources use only the portable hash: no noise(, fbm( or randomF(', () => {
  for (const pattern of PATTERN_PACK) {
    const code = stripComments(pattern.code);
    for (const forbidden of ['noise', 'fbm', 'randomF']) {
      assert.ok(!new RegExp(`\\b${forbidden}\\s*\\(`).test(code), `${pattern.id} must not call ${forbidden}()`);
    }
  }
  const used = new Set(PATTERN_PACK.flatMap(p => stripComments(p.code).match(/\bh(?:noise|fbm|rand)\b/g) || []));
  assert.deepEqual([...used].sort(), ['hfbm', 'hnoise', 'hrand']);
});

// The same numbers are asserted by the card's parity harness. Do not change a
// value here without changing the C++ side: they pin the integer algorithm
// documented above BUILTINS in patterns.js.
const builtin = expression => {
  const { fn, error } = compile(`return [${expression}];`);
  assert.equal(error, null);
  return fn(0, 0, 0, 0, 0, 1, [{ r: 1, g: 1, b: 1 }], 0, 0, {}, 's', 0, 0, 0, 0)[0];
};

const HASH_VECTORS = [
  ['hrand(0)', 0],
  ['hrand(1)', 0.9670309601351619],
  ['hrand(0.5)', 0.8754366040229797],
  ['hrand(-3.25)', 0.8605854567140341],
  ['hrand(1234.567)', 0.9971692806575447],
  ['hrand(3000000)', 0.15663938666693866],
  ['hnoise(0, 0)', 0],
  ['hnoise(0.5, 0)', 0.21351787634193897],
  ['hnoise(1.25, 2.75)', 0.7714951440727873],
  ['hnoise(-1.5, -0.25)', 0.29993380428277305],
  ['hnoise(37.1, -12.9)', 0.4644496199174001],
  ['hnoise(2)', 0.6726807311642915],
  ['hfbm(0.3, 0.7)', 0.49526818247729165],
  ['hfbm(1.25, 2.75, 2)', 0.4569195335865288],
  ['hfbm(-4.2, 9.1, 3)', 0.6542920189371854],
  ['hfbm(0.3, 0.7, 9)', 0.49526818247729165], // octaves are capped at 4
];

test('hrand, hnoise and hfbm match the fixed card test vectors exactly', () => {
  for (const [expression, expected] of HASH_VECTORS) {
    assert.equal(builtin(expression), expected, expression);
  }
});

test('the hash matches an independent BigInt implementation of lowbias32', () => {
  const M = 0xffffffffn;
  const ref = value => {
    let x = BigInt(value) & M;
    x ^= x >> 16n; x = (x * 0x7feb352dn) & M;
    x ^= x >> 15n; x = (x * 0x846ca68bn) & M;
    x ^= x >> 16n;
    return Number(x) / 4294967296;
  };
  for (const seed of [1, 0.5, -3.25, 1234.567, 7]) {
    assert.equal(builtin(`hrand(${seed})`), ref(BigInt(Math.round(seed * 1024) | 0)), `hrand(${seed})`);
  }
  const lattice = (ix, iy) => ref(Number((BigInt.asUintN(32, BigInt(ix) * 0x9E3779B1n)) ^ (BigInt.asUintN(32, BigInt(iy) * 0x85EBCA77n))));
  assert.equal(builtin('hnoise(3, -2)'), lattice(3, -2), 'hnoise on a lattice point is the lattice value');
});

test('hnoise and hfbm stay in range and are deterministic', () => {
  for (let i = 0; i < 400; i++) {
    const x = Math.sin(i * 12.9898) * 50, y = Math.cos(i * 4.1414) * 50;
    const n = builtin(`hnoise(${x}, ${y})`), f = builtin(`hfbm(${x}, ${y}, 4)`);
    assert.ok(n >= 0 && n < 1 && f >= 0 && f < 0.9375 + 1e-9);
    assert.equal(builtin(`hnoise(${x}, ${y})`), n);
  }
});

test('the pack passes the compile-time denylist', () => {
  for (const pattern of PATTERN_PACK) assert.equal(compile(pattern.code).error, null, pattern.id);
});
