/**
 * patternPack.js — "Pattern pack 1" (shape-1): ten patterns that use the SHAPE
 * of the piece (radius and angle around the centre, x/y position) rather than
 * the order of the lights along a strip.
 *
 * The rules every pattern here follows (patternPack.test.js enforces most):
 *
 *  - Sound changes HOW MUCH (size, brightness, density, contrast), never HOW
 *    FAST. bass / mid / hi never appear in a time, phase or rotation term, and
 *    no single statement mixes `t` with a sound value.
 *  - With bass = mid = hi = 0 each pattern is a calm, complete picture, never
 *    dark. Sound only adds to it.
 *  - Colour comes from samplePalette() where it makes sense, so the palette
 *    control works; the warm ones (embers, fireflies) use their own hues.
 *  - Card-portable maths only: sin, cos, hnoise, hfbm (3 octaves at most), polar,
 *    fract, smoothstep, exp, sqrt and hrand hashes. The h-prefixed hash and noise
 *    are integer-exact on the card; noise, fbm and randomF are not allowed here.
 *    No arrays per pixel, no
 *    loop over more than 32 steps, no Math.random, no Date. Points and drops
 *    are stateless functions of t and a hash, so a frame depends only on its
 *    inputs.
 *
 * `pack` and `listens` are metadata for the Studio. `listens` is the sound band
 * the pattern answers to: 'lows' (bass), 'mids' or 'highs' (hi).
 */

const entry = definition => Object.freeze(definition);

export const PATTERN_PACK_ID = 'shape-1';

export const PATTERN_PACK = Object.freeze([
  entry({
    id: 'shape-petal-bloom', name: 'Petal Bloom',
    desc: 'Petals open from the centre on a slow cycle, one after another round the piece',
    preview: 'conic-gradient(from 0deg,#ffb6c8,#c8587a,#ffb6c8,#c8587a,#ffb6c8)',
    pack: PATTERN_PACK_ID, listens: 'lows',
    code:
`// @param petals   float 6.0 3.0 12.0
// @param softness float 0.5 0.1 1.0
const n = max(3, round(params.petals));
const { r, a } = polar(x, y);
const spot = a * n;
const copy = floor(spot);
const across = abs(fract(spot) - 0.5) * 2;
const cycle = wave(t * 0.06 + copy / n);
const reach = 0.16 + cycle * 0.42;
const width = 0.5 + params.softness * 0.2 + bass * 0.3;
const u = clamp(r / reach, 0, 1.2);
const outline = width * (0.35 + 0.65 * sin(PI * clamp(u * 0.85 + 0.1, 0, 1)));
const edge = 0.05 + params.softness * 0.25;
const petal = (1 - smoothstep(outline - edge, outline + 0.001, across)) * (1 - smoothstep(0.7, 1.0, u));
const core = exp(-r * r * 60);
const glow = 0.08 + 0.06 * exp(-r * 3);
const shade = 0.55 + 0.45 * (1 - clamp(u, 0, 1));
const v = clamp(petal * shade + core * 0.5 + glow, 0, 1);
const c = samplePalette(0.12 + clamp(u, 0, 1) * 0.4 + cycle * 0.12);
return { r: c.r * v, g: c.g * v, b: c.b * v };`,
  }),
  entry({
    id: 'shape-spiral-galaxy', name: 'Spiral Galaxy',
    desc: 'Soft arms turn slowly round a warm core, with faint star dust between them',
    preview: 'radial-gradient(circle,#ffe2b0 0%,#c0709a 25%,#3a2a6a 60%,#0a0a1c 100%)',
    pack: PATTERN_PACK_ID, listens: 'highs',
    code:
`// @param arms float 3.0 2.0 4.0
// @param dust float 0.5 0.0 1.0
const arms = max(2, round(params.arms));
const { r, a } = polar(x, y);
const coil = a * arms + log(r + 0.07) * 1.5;
const armPhase = coil - t * 0.035;
const arm = pow(wave(armPhase), 2.2);
const reachFade = 1 - smoothstep(0.18, 0.62, r);
const body = arm * (0.3 + 0.7 * exp(-r * 2.5)) * reachFade;
const bulge = exp(-r * r * 28);
const haze = 0.1 + 0.07 * hfbm(x * 3, y * 3, 2);
const cell = 15;
const cx = floor(x * cell);
const cy = floor(y * cell);
const seed = cx * 13.7 + cy * 57.3;
const rank = hrand(seed);
const gate = 0.84 - params.dust * 0.1 - hi * 0.3;
const px = (cx + 0.25 + 0.5 * hrand(seed + 1.3)) / cell;
const py = (cy + 0.25 + 0.5 * hrand(seed + 2.9)) / cell;
const near = distance(x, y, px, py);
const alive = smoothstep(gate, gate + 0.06, rank);
const blink = 0.55 + 0.45 * sin(t * 0.5 + rank * 90);
const star = alive * blink * exp(-near * near / 0.00012) * (1 + hi * 1.2);
const armColor = samplePalette(0.62 - r * 0.9 + arm * 0.12);
const coreColor = samplePalette(0.08);
const lit = clamp(body * 1.15 + haze, 0, 1);
const dust = clamp(star, 0, 1);
return {
  r: armColor.r * lit + coreColor.r * bulge * 0.9 + 255 * dust * 0.9,
  g: armColor.g * lit + coreColor.g * bulge * 0.9 + 245 * dust * 0.9,
  b: armColor.b * lit + coreColor.b * bulge * 0.9 + 225 * dust * 0.9,
};`,
  }),
  entry({
    id: 'shape-ring-tide', name: 'Ring Tide',
    desc: 'Soft rings are born at the centre and drift out to the rim, fading as they go',
    preview: 'radial-gradient(circle,#0b3a5a 0%,#3aa0b8 22%,#0b3a5a 36%,#3aa0b8 54%,#0b3a5a 72%,#06202e 100%)',
    pack: PATTERN_PACK_ID, listens: 'lows',
    code:
`// @param rings    float 5.0 2.0 10.0
// @param softness float 0.5 0.1 1.0
const { r } = polar(x, y);
const flow = r * params.rings * 1.4 - t * 0.09;
const ringId = floor(flow);
const d = abs(fract(flow) - 0.5);
const thick = 0.1 + params.softness * 0.14 + bass * 0.14;
const ring = exp(-(d / thick) * (d / thick));
const born = smoothstep(0.0, 0.07, r);
const fade = 1 - smoothstep(0.3, 0.68, r);
const lively = 0.7 + 0.3 * hrand(ringId * 3.7);
const lift = 0.62 + 0.38 * bass;
const water = 0.08 + 0.07 * (1 - r);
const v = clamp(ring * born * fade * lively * lift + water, 0, 1);
const c = samplePalette(0.18 + r * 0.9 + ringId * 0.03);
return { r: c.r * v, g: c.g * v, b: c.b * v };`,
  }),
  entry({
    id: 'shape-interference', name: 'Moire Interference',
    desc: 'Two slow-wandering ripple sources multiply into soft moire bands',
    preview: 'repeating-radial-gradient(circle at 35% 40%,#e8c0ff 0,#4a2a7a 14px,#e8c0ff 28px)',
    pack: PATTERN_PACK_ID, listens: 'mids',
    code:
`// @param rings  float 6.0 3.0 14.0
// @param wander float 0.28 0.1 0.4
const k = params.rings * TAU;
const ax = 0.5 + params.wander * sin(t * 0.07 + 0.4);
const ay = 0.5 + params.wander * sin(t * 0.053 + 1.9);
const bx = 0.5 + params.wander * sin(t * 0.061 + 3.1);
const by = 0.5 + params.wander * cos(t * 0.047);
const da = distance(x, y, ax, ay);
const db = distance(x, y, bx, by);
const ripA = sin(da * k - t * 0.5);
const ripB = sin(db * k - t * 0.5);
const band = 0.5 + 0.5 * ripA * ripB;
const crisp = 0.5 - 0.36 * mid;
const shaped = smoothstep(0.5 - crisp, 0.5 + crisp, band);
const v = 0.1 + 0.9 * shaped;
const c = samplePalette(0.1 + shaped * 0.45 + (da - db) * 0.3);
return { r: c.r * v, g: c.g * v, b: c.b * v };`,
  }),
  entry({
    id: 'shape-aurora-veil', name: 'Aurora Veil',
    desc: 'Vertical curtains sway across the piece and fade toward the bottom',
    preview: 'linear-gradient(90deg,#0a3a3a 0%,#3ad0a0 25%,#1a6a7a 45%,#7a5ad0 70%,#0a3a3a 100%)',
    pack: PATTERN_PACK_ID, listens: 'lows',
    code:
`// @param curtains float 3.0 1.5 6.0
// @param sway     float 0.5 0.0 1.0
const warp = hfbm(x * 1.4 + t * 0.025, y * 0.6 - t * 0.018, 2) - 0.5;
const column = x * params.curtains + warp * (0.8 + params.sway * 2.4);
const fold = hfbm(column + t * 0.02, y * 0.3 - t * 0.015, 3);
const sheet = smoothstep(0.26, 0.62, fold);
const streak = 0.78 + 0.22 * hnoise(x * 22 + warp * 6, t * 0.04);
const hem = 0.7 - bass * 0.2;
const hang = 1 - smoothstep(hem - 0.4, hem + 0.35, y);
const bright = 0.78 + 0.5 * bass;
const sky = 0.07 + 0.04 * (1 - y);
const v = clamp(sheet * streak * hang * bright + sky, 0, 1);
const c = samplePalette(0.3 + fold * 0.3 + (1 - y) * 0.18);
return { r: c.r * v, g: c.g * v, b: c.b * v };`,
  }),
  entry({
    id: 'shape-fireflies', name: 'Fireflies',
    desc: 'Soft lights drift and blink slowly in the dark; more of them wake when the highs are bright',
    preview: 'radial-gradient(circle at 30% 40%,#e8e070 0,#4a5a2a 8%,transparent 16%),radial-gradient(circle at 68% 62%,#e8e070 0,#4a5a2a 8%,transparent 16%),#0f1c1a',
    pack: PATTERN_PACK_ID, listens: 'highs',
    code:
`// @param glow  float 0.08 0.03 0.14
// @param drift float 1.0 0.3 2.0
let light = 0;
const awakeLimit = 0.34 + hi * 0.7;
const r2 = params.glow * params.glow;
for (let i = 0; i < 24; i++) {
  const rank = fract(i * 0.618034 + 0.11);
  const awake = clamp((awakeLimit - rank) * 12, 0, 1);
  if (awake > 0) {
    const s = i * 7.31 + 1.7;
    const f1 = 0.035 + 0.05 * hrand(s + 1.0);
    const f2 = 0.03 + 0.05 * hrand(s + 2.0);
    const ph1 = TAU * hrand(s + 3.0);
    const ph2 = TAU * hrand(s + 4.0);
    const px = 0.5 + 0.4 * sin(t * f1 * params.drift + ph1) + 0.08 * sin(t * f2 * 3.1 * params.drift + ph2);
    const py = 0.5 + 0.4 * sin(t * f2 * params.drift + ph2) + 0.08 * sin(t * f1 * 2.7 * params.drift + ph1);
    const dx = x - px;
    const dy = y - py;
    const d2 = dx * dx + dy * dy;
    const pulse = smoothstep(0.15, 0.85, wave(t * (0.07 + 0.08 * f1 * 10) + ph1));
    const blink = 0.3 + 0.7 * pulse;
    const shine = exp(-d2 / r2) * 0.75 + exp(-d2 / (r2 * 0.1)) * 0.55;
    light += shine * blink * awake;
  }
}
const mist = 0.1 + 0.08 * hfbm(x * 2.5 + t * 0.02, y * 2.5 - t * 0.015, 2);
const night = samplePalette(0.55);
const lamp = hsv(0.15, 0.7, 1);
const lum = clamp(light, 0, 1);
return {
  r: night.r * mist + lamp.r * lum,
  g: night.g * mist + lamp.g * lum,
  b: night.b * mist + lamp.b * lum,
};`,
  }),
  entry({
    id: 'shape-rising-embers', name: 'Rising Embers',
    desc: 'Heat rises from the bottom of the piece in slow, flickering tongues with a few drifting sparks',
    preview: 'linear-gradient(0deg,#ffd070 0%,#e8501a 30%,#6a1008 62%,#1a0604 100%)',
    pack: PATTERN_PACK_ID, listens: 'lows',
    code:
`// @param height  float 0.55 0.25 0.9
// @param flicker float 0.5 0.0 1.0
const rise = hfbm(x * 3.0 + 0.4 * sin(t * 0.11), y * 2.6 + t * 0.32, 3);
const above = 1 - y;
const ht = params.height * (1 + bass * 0.5);
const heat = clamp(1 - above / ht, 0, 1);
const flame = clamp(heat * 1.3 + (rise - 0.5) * (0.5 + params.flicker) * 1.4 * (0.35 + heat), 0, 1);
const crown = 1 - smoothstep(ht, ht + 0.22, above);
const f = flame * crown;
const col = floor(x * 16);
const eh = hrand(col * 3.3 + 0.7);
const lifeT = fract(t * (0.025 + 0.03 * eh) + eh * 9);
const ex = (col + 0.5 + 0.3 * sin(t * 0.35 + eh * 20)) / 16;
const ey = 1 - lifeT * 0.9;
const ed = (x - ex) * (x - ex) + (y - ey) * (y - ey);
const ember = exp(-ed / 0.00018) * (1 - lifeT) * 0.85;
const glowFloor = 0.05 * smoothstep(0.0, 0.5, above);
const v = clamp(f + ember + glowFloor, 0, 1);
return hsv(0.01 + 0.1 * pow(v, 1.5), 1 - 0.3 * pow(v, 3), pow(v, 1.1));`,
  }),
  entry({
    id: 'shape-kaleido-flow', name: 'Kaleido Flow',
    desc: 'Slow colour flows through mirrored wedges, so every wedge matches its neighbour',
    preview: 'conic-gradient(from 0deg,#7a3a9a,#e87aa0,#f0c070,#e87aa0,#7a3a9a,#e87aa0,#f0c070,#e87aa0,#7a3a9a)',
    pack: PATTERN_PACK_ID, listens: 'mids',
    code:
`// @param folds float 6.0 3.0 12.0
// @param scale float 2.2 1.0 5.0
const pairs = max(2, round(params.folds / 2));
const n = pairs * 2;
const wedge = TAU / n;
const { r, a } = polar(x, y);
const spot = a * n;
const slice = floor(spot);
const inner = fract(spot);
const mirrored = mod(slice, 2) == 1 ? 1 - inner : inner;
const fa = mirrored * wedge;
const fx = cos(fa) * r * params.scale;
const fy = sin(fa) * r * params.scale;
const warp = hfbm(fx * 1.3 - t * 0.03, fy * 1.3 + t * 0.025, 2);
const field = hfbm(fx + warp * 1.4 + t * 0.02, fy + warp * 1.4 - t * 0.015, 3);
const body = smoothstep(0.32 - mid * 0.1, 0.68, field);
const val = 0.2 + (0.6 + 0.22 * mid) * body;
const sat = 0.62 + 0.38 * mid;
const c = samplePalette(field * 1.1 + r * 0.35);
const lum = (c.r + c.g + c.b) / 3;
const vignette = 1 - 0.35 * smoothstep(0.35, 0.75, r);
return {
  r: mix(lum, c.r, sat) * val * vignette,
  g: mix(lum, c.g, sat) * val * vignette,
  b: mix(lum, c.b, sat) * val * vignette,
};`,
  }),
  entry({
    id: 'shape-breathing-mandala', name: 'Breathing Mandala',
    desc: 'Concentric rings and petals breathe slowly, each copy a little behind the last',
    preview: 'repeating-radial-gradient(circle,#f0c8a0 0,#a0507a 10px,#f0c8a0 20px)',
    pack: PATTERN_PACK_ID, listens: 'lows',
    code:
`// @param folds float 8.0 3.0 12.0
// @param rings float 5.0 2.0 10.0
const n = max(3, round(params.folds));
const { r, a } = polar(x, y);
const spot = a * n;
const copy = floor(spot);
const local = fract(spot);
// The breath travels smoothly once around the piece: no step between copies.
const lag = sin(t * 0.2 - a * TAU);
const sway = lag * 0.5;
const lobe = 0.5 + 0.5 * cos((local - 0.5) * TAU);
const rings = 0.5 + 0.5 * sin(r * params.rings * TAU - 1.2 + sway);
const petalMod = pow(lobe, 0.6 + r * 2.0);
const form = mix(rings, rings * petalMod, 0.6);
const inhale = 0.5 + 0.5 * lag;
const depth = 0.3 + bass * 0.5;
const breathe = 1 - depth * (1 - inhale);
const rim = 1 - 0.5 * smoothstep(0.45, 0.75, r);
const core = exp(-r * r * 40) * 0.35;
const v = clamp((0.2 + 0.8 * form) * breathe * rim + core, 0, 1);
const c = samplePalette(0.08 + r * 0.8 + (0.5 + 0.5 * cos(a * TAU)) * 0.12);
return { r: c.r * v, g: c.g * v, b: c.b * v };`,
  }),
  entry({
    id: 'shape-rain-on-water', name: 'Rain on Water',
    desc: 'Drops land at scattered points and send slow rings across a calm surface; louder sound brings more and brighter drops',
    preview: 'radial-gradient(circle at 40% 45%,transparent 8%,#6ab0d0 10%,transparent 14%,#4a90b0 22%,transparent 26%),#0c2a3a',
    pack: PATTERN_PACK_ID, listens: 'mids',
    code:
`// @param slots float 6.0 3.0 8.0
// @param ring  float 0.04 0.02 0.09
const level = max(bass, max(mid, hi));
const activity = 0.35 + level * 0.65;
const slotCount = round(params.slots);
let wet = 0;
for (let i = 0; i < 8; i++) {
  if (i < slotCount) {
    const period = 6.5 + i * 1.3;
    const clock = t / period + i * 0.37;
    const cycle = floor(clock);
    const age = fract(clock);
    const seed = cycle * 17.13 + i * 3.7;
    const px = 0.12 + 0.76 * hrand(seed);
    const py = 0.12 + 0.76 * hrand(seed + 1.3);
    const gate = i == 0 ? 0 : hrand(seed + 2.9);
    const live = clamp((activity - gate) * 8, 0, 1);
    const d = distance(x, y, px, py);
    const front = age * 0.5;
    const w = params.ring * (0.7 + age);
    const e1 = (d - front) / w;
    const e2 = (d - front * 0.62) / w;
    wet += (exp(-e1 * e1) + exp(-e2 * e2) * 0.45) * pow(1 - age, 1.6) * live;
  }
}
const calm = hfbm(x * 3 + t * 0.02, y * 3 - t * 0.017, 2);
const base = 0.17 + 0.1 * calm;
const water = samplePalette(0.55 + calm * 0.15);
const crest = samplePalette(0.72);
const lit = clamp(wet * (0.55 + 0.6 * level), 0, 1);
return {
  r: water.r * base + crest.r * lit * 0.9,
  g: water.g * base + crest.g * lit * 0.9,
  b: water.b * base + crest.b * lit * 0.9,
};`,
  }),
]);

export default PATTERN_PACK;
