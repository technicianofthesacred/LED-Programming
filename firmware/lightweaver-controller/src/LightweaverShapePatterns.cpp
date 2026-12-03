#include "LightweaverShapePatterns.h"

#include <cmath>
#include <cstring>

namespace lightweaver {
namespace {

constexpr double kTauD = 6.283185307179586;
constexpr float kTauF = 6.2831855f;
constexpr float kPiF = 3.14159265f;
// JS wave() multiplies by this literal, not by tau. Keep it: the difference is
// 5e-6 per cycle, which would show after a long run.
constexpr double kWaveK = 6.28318;
constexpr float kWaveKF = 6.28318f;

struct Col { float r, g, b; };

// ── Small maths, shaped like the JS builtins ────────────────────────────────

inline float clampf(float v, float a, float b) { return v < a ? a : v > b ? b : v; }
inline float fractf(float x) { return x - std::floor(x); }
inline double fractd(double x) { return x - std::floor(x); }
inline float roundf_js(float x) { return std::floor(x + 0.5f); }
inline int roundi(float x) { return (int)std::floor(x + 0.5f); }
inline float smoothstepf(float e0, float e1, float x) {
  float t = clampf((x - e0) / (e1 - e0), 0.0f, 1.0f);
  return t * t * (3.0f - 2.0f * t);
}
inline double smoothstepd(double e0, double e1, double x) {
  double t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3.0 - 2.0 * t);
}
inline float waveF(float x) { return (std::sin(x * kWaveKF) + 1.0f) * 0.5f; }
inline double waveD(double x) { return (std::sin(x * kWaveK) + 1.0) * 0.5; }
inline float mixf(float a, float b, float t) { return a + (b - a) * t; }
inline float maxf(float a, float b) { return a > b ? a : b; }

template <class T>
inline int32_t satInt(T v) {
  if (!(v == v)) return 0;
  if (v > (T)2.0e9) return 2000000000;
  if (v < (T)-2.0e9) return -2000000000;
  return (int32_t)v;
}

inline int32_t toInt32Wrap(double v) {
  if (v >= -2147483648.0 && v <= 2147483647.0) return (int32_t)v;
  double m = std::fmod(v, 4294967296.0);
  if (m < 0) m += 4294967296.0;
  return (int32_t)(uint32_t)m;
}

// ── Portable hash ───────────────────────────────────────────────────────────

inline uint32_t lowbias(uint32_t x) {
  x ^= x >> 16; x *= 0x7feb352dU;
  x ^= x >> 15; x *= 0x846ca68bU;
  x ^= x >> 16;
  return x;
}

template <class T>
inline T lattice(uint32_t ix, uint32_t iy) {
  return (T)lowbias((ix * 0x9E3779B1U) ^ (iy * 0x85EBCA77U)) / (T)4294967296.0;
}

// hnoise at (x + xBase, y + yBase), where xBase and yBase are integers kept
// apart so a large time offset stays exact. With both zero it is plain hnoise.
template <class T>
inline T hnoiseT(T x, int32_t xBase, T y, int32_t yBase) {
  T xfl = std::floor(x), yfl = std::floor(y);
  T xf = x - xfl, yf = y - yfl;
  uint32_t xi = (uint32_t)(satInt(xfl) + xBase);
  uint32_t yi = (uint32_t)(satInt(yfl) + yBase);
  T sx = xf * xf * ((T)3 - (T)2 * xf);
  T sy = yf * yf * ((T)3 - (T)2 * yf);
  T a = lattice<T>(xi, yi), b = lattice<T>(xi + 1, yi);
  T c = lattice<T>(xi, yi + 1), d = lattice<T>(xi + 1, yi + 1);
  T top = a + (b - a) * sx;
  T bottom = c + (d - c) * sx;
  return top + (bottom - top) * sy;
}

template <class T>
T hfbmT(T x, T y, int octaves) {
  T v = 0, amp = (T)0.5, freq = 1;
  int n = octaves < 4 ? octaves : 4;
  for (int i = 0; i < n; i++) {
    v += hnoiseT<T>(x * freq, 0, y * freq, 0) * amp;
    freq *= (T)2; amp *= (T)0.5;
  }
  return v;
}

// hfbm with a per-octave time offset (see ShapeOctaveOffset).
inline float hfbmOff(float x, float y, int octaves, const ShapeOctaveOffset& o) {
  float v = 0, amp = 0.5f, freq = 1.0f;
  int n = octaves < 4 ? octaves : 4;
  for (int k = 0; k < n; k++) {
    v += hnoiseT<float>(x * freq + o.xf[k], o.xi[k], y * freq + o.yf[k], o.yi[k]) * amp;
    freq *= 2.0f; amp *= 0.5f;
  }
  return v;
}

void makeOffset(double ox, double oy, ShapeOctaveOffset& o) {
  double freq = 1.0;
  for (int k = 0; k < 4; k++) {
    double X = ox * freq, Y = oy * freq;
    double fx = std::floor(X), fy = std::floor(Y);
    o.xi[k] = toInt32Wrap(fx); o.xf[k] = (float)(X - fx);
    o.yi[k] = toInt32Wrap(fy); o.yf[k] = (float)(Y - fy);
    freq *= 2.0;
  }
}

// ── Colour ──────────────────────────────────────────────────────────────────

Col samplePal(const ShapePalette& p, float t) {
  t = fractf(t < 0 ? t + 1.0f : t);
  int last = p.count > 0 ? p.count - 1 : 0;
  float pos = t * (float)last;
  int i = (int)std::floor(pos);
  if (i > last) i = last;
  float f = pos - (float)i;
  int j = i >= last ? last : i + 1;
  const float* a = p.rgb[i];
  const float* b = p.rgb[j];
  return {(a[0] + (b[0] - a[0]) * f) * 255.0f,
          (a[1] + (b[1] - a[1]) * f) * 255.0f,
          (a[2] + (b[2] - a[2]) * f) * 255.0f};
}

inline float cByte(float v) { return roundf_js(v < 0 ? 0.0f : v > 1 ? 255.0f : v * 255.0f); }

// JS hsv(): already rounded to whole 0..255.
Col hsvJs(float h, float s, float v) {
  h = std::fmod(std::fmod(h, 1.0f) + 1.0f, 1.0f);
  int i = (int)std::floor(h * 6.0f);
  float f = h * 6.0f - (float)i;
  float p = v * (1.0f - s), q = v * (1.0f - f * s), tt = v * (1.0f - (1.0f - f) * s);
  float c[3];
  switch (i % 6) {
    case 0: c[0] = v; c[1] = tt; c[2] = p; break;
    case 1: c[0] = q; c[1] = v; c[2] = p; break;
    case 2: c[0] = p; c[1] = v; c[2] = tt; break;
    case 3: c[0] = p; c[1] = q; c[2] = v; break;
    case 4: c[0] = tt; c[1] = p; c[2] = v; break;
    default: c[0] = v; c[1] = p; c[2] = q; break;
  }
  return {cByte(c[0]), cByte(c[1]), cByte(c[2])};
}

uint8_t toByte(float v) {
  if (!(v == v)) return 0;
  v = roundf_js(v);
  return v <= 0 ? 0 : v >= 255 ? 255 : (uint8_t)v;
}

// ── Static tables (built once, independent of time and params) ─────────────

struct CellTable {  // spiral galaxy star cells, 16 x 16
  float rank[256], px[256], py[256];
  CellTable() {
    for (int cy = 0; cy < 16; cy++) {
      for (int cx = 0; cx < 16; cx++) {
        double seed = cx * 13.7 + cy * 57.3;
        int k = cy * 16 + cx;
        rank[k] = (float)shapeHrand(seed);
        px[k] = (float)((cx + 0.25 + 0.5 * shapeHrand(seed + 1.3)) / 15.0);
        py[k] = (float)((cy + 0.25 + 0.5 * shapeHrand(seed + 2.9)) / 15.0);
      }
    }
  }
};
const CellTable& cellTable() { static const CellTable table; return table; }

struct EmberColumns {  // rising embers, columns 0..16 (x == 1 lands in 16)
  double eh[17];
  EmberColumns() { for (int c = 0; c < 17; c++) eh[c] = shapeHrand(c * 3.3 + 0.7); }
};
const EmberColumns& emberColumns() { static const EmberColumns table; return table; }

// ── Pattern table ───────────────────────────────────────────────────────────

struct PatternInfo {
  const char* name;
  const char* paramName[2];
  float def[2], lo[2], hi[2];
};

const PatternInfo kPatterns[kShapePatternCount] = {
  {"petal-bloom", {"petals", "softness"}, {6.0f, 0.5f}, {3.0f, 0.1f}, {12.0f, 1.0f}},
  {"spiral-galaxy", {"arms", "dust"}, {3.0f, 0.5f}, {2.0f, 0.0f}, {4.0f, 1.0f}},
  {"ring-tide", {"rings", "softness"}, {5.0f, 0.5f}, {2.0f, 0.1f}, {10.0f, 1.0f}},
  {"interference", {"rings", "wander"}, {6.0f, 0.28f}, {3.0f, 0.1f}, {14.0f, 0.4f}},
  {"aurora-veil", {"curtains", "sway"}, {3.0f, 0.5f}, {1.5f, 0.0f}, {6.0f, 1.0f}},
  {"fireflies", {"glow", "drift"}, {0.08f, 1.0f}, {0.03f, 0.3f}, {0.14f, 2.0f}},
  {"rising-embers", {"height", "flicker"}, {0.55f, 0.5f}, {0.25f, 0.0f}, {0.9f, 1.0f}},
  {"kaleido-flow", {"folds", "scale"}, {6.0f, 2.2f}, {3.0f, 1.0f}, {12.0f, 5.0f}},
  {"breathing-mandala", {"folds", "rings"}, {8.0f, 5.0f}, {3.0f, 2.0f}, {12.0f, 10.0f}},
  {"rain-on-water", {"slots", "ring"}, {6.0f, 0.04f}, {3.0f, 0.02f}, {8.0f, 0.09f}},
};

// Table layout constants shared by prepare and render.
constexpr int kFireflyCount = 24;
constexpr int kRainSlots = 8;
constexpr int kEmberColumnCount = 17;
constexpr int kRingTable = 32;  // ring ids -1 .. 30 (index = ring floor + 1)

// ── Patterns ────────────────────────────────────────────────────────────────

Col petalBloom(const ShapePixel& px, const ShapeFrame& fr, const float* p,
               const ShapePalette& pal, const ShapeBands& b) {
  int n = roundi(p[0]) > 3 ? roundi(p[0]) : 3;
  float softness = p[1];
  float r = px.r;
  float spot = px.a * (float)n;
  float copy = std::floor(spot);
  float across = std::fabs((spot - copy) - 0.5f) * 2.0f;
  float cycle = (std::sin(fr.f[0] + copy / (float)n * kWaveKF) + 1.0f) * 0.5f;
  float reach = 0.16f + cycle * 0.42f;
  float width = 0.5f + softness * 0.2f + b.bass * 0.3f;
  float u = clampf(r / reach, 0.0f, 1.2f);
  float outline = width * (0.35f + 0.65f * std::sin(kPiF * clampf(u * 0.85f + 0.1f, 0.0f, 1.0f)));
  float edge = 0.05f + softness * 0.25f;
  float petal = (1.0f - smoothstepf(outline - edge, outline + 0.001f, across)) *
                (1.0f - smoothstepf(0.7f, 1.0f, u));
  float core = std::exp(-r * r * 60.0f);
  float glow = 0.08f + 0.06f * std::exp(-r * 3.0f);
  float uc = clampf(u, 0.0f, 1.0f);
  float shade = 0.55f + 0.45f * (1.0f - uc);
  float v = clampf(petal * shade + core * 0.5f + glow, 0.0f, 1.0f);
  Col c = samplePal(pal, 0.12f + uc * 0.4f + cycle * 0.12f);
  return {c.r * v, c.g * v, c.b * v};
}

Col spiralGalaxy(const ShapePixel& px, const ShapeFrame& fr, const float* p,
                 const ShapePalette& pal, const ShapeBands& b) {
  int arms = roundi(p[0]) > 2 ? roundi(p[0]) : 2;
  float dustParam = p[1];
  float r = px.r;
  float coil = px.a * (float)arms + std::log(r + 0.07f) * 1.5f;
  float arm = std::pow((std::sin(coil * kWaveKF - fr.f[0]) + 1.0f) * 0.5f, 2.2f);
  float reachFade = 1.0f - smoothstepf(0.18f, 0.62f, r);
  float body = arm * (0.3f + 0.7f * std::exp(-r * 2.5f)) * reachFade;
  float bulge = std::exp(-r * r * 28.0f);
  float haze = 0.1f + 0.07f * hfbmT<float>(px.x * 3.0f, px.y * 3.0f, 2);
  int cx = satInt(std::floor(px.x * 15.0f)), cy = satInt(std::floor(px.y * 15.0f));
  cx = cx < 0 ? 0 : cx > 15 ? 15 : cx;
  cy = cy < 0 ? 0 : cy > 15 ? 15 : cy;
  const CellTable& cells = cellTable();
  int k = cy * 16 + cx;
  float rank = cells.rank[k];
  float gate = 0.84f - dustParam * 0.1f - b.hi * 0.3f;
  float alive = smoothstepf(gate, gate + 0.06f, rank);
  float dust = 0.0f;
  if (alive > 0.0f) {
    float dx = px.x - cells.px[k], dy = px.y - cells.py[k];
    float near2 = dx * dx + dy * dy;
    if (near2 < 0.0024f) {  // exp(-20) beyond this
      float blink = 0.55f + 0.45f * std::sin(fr.f[1] + rank * 90.0f);
      float star = alive * blink * std::exp(-near2 / 0.00012f) * (1.0f + b.hi * 1.2f);
      dust = clampf(star, 0.0f, 1.0f);
    }
  }
  Col armColor = samplePal(pal, 0.62f - r * 0.9f + arm * 0.12f);
  Col coreColor = samplePal(pal, 0.08f);
  float lit = clampf(body * 1.15f + haze, 0.0f, 1.0f);
  return {armColor.r * lit + coreColor.r * bulge * 0.9f + 255.0f * dust * 0.9f,
          armColor.g * lit + coreColor.g * bulge * 0.9f + 245.0f * dust * 0.9f,
          armColor.b * lit + coreColor.b * bulge * 0.9f + 225.0f * dust * 0.9f};
}

Col ringTide(const ShapePixel& px, const ShapeFrame& fr, const float* p,
             const ShapePalette& pal, const ShapeBands& b) {
  float rings = p[0], softness = p[1];
  float r = px.r;
  float flow = r * rings * 1.4f - fr.f[0];
  float fl = std::floor(flow);
  float d = std::fabs((flow - fl) - 0.5f);
  int base = satInt(fl);
  float thick = 0.1f + softness * 0.14f + b.bass * 0.14f;
  float q = d / thick;
  float ring = std::exp(-q * q);
  float born = smoothstepf(0.0f, 0.07f, r);
  float fade = 1.0f - smoothstepf(0.3f, 0.68f, r);
  float lively, palOff;
  int idx = base + 1;
  if (idx >= 0 && idx < kRingTable) {
    lively = fr.tab[idx];
    palOff = fr.tab[kRingTable + idx];
  } else {  // far outside the table: exact, slow
    double id = (double)((int64_t)base - (int64_t)fr.i[0]);
    lively = (float)(0.7 + 0.3 * shapeHrand(id * 3.7));
    palOff = (float)fractd(id * 0.03);
  }
  float lift = 0.62f + 0.38f * b.bass;
  float water = 0.08f + 0.07f * (1.0f - r);
  float v = clampf(ring * born * fade * lively * lift + water, 0.0f, 1.0f);
  Col c = samplePal(pal, 0.18f + r * 0.9f + palOff);
  return {c.r * v, c.g * v, c.b * v};
}

Col interference(const ShapePixel& px, const ShapeFrame& fr, const float* p,
                 const ShapePalette& pal, const ShapeBands& b) {
  float k = p[0] * kTauF;
  float dxa = px.x - fr.f[0], dya = px.y - fr.f[1];
  float dxb = px.x - fr.f[2], dyb = px.y - fr.f[3];
  float da = std::sqrt(dxa * dxa + dya * dya);
  float db = std::sqrt(dxb * dxb + dyb * dyb);
  float ripA = std::sin(da * k - fr.f[4]);
  float ripB = std::sin(db * k - fr.f[4]);
  float band = 0.5f + 0.5f * ripA * ripB;
  float crisp = 0.5f - 0.36f * b.mid;
  float shaped = smoothstepf(0.5f - crisp, 0.5f + crisp, band);
  float v = 0.1f + 0.9f * shaped;
  Col c = samplePal(pal, 0.1f + shaped * 0.45f + (da - db) * 0.3f);
  return {c.r * v, c.g * v, c.b * v};
}

Col auroraVeil(const ShapePixel& px, const ShapeFrame& fr, const float* p,
               const ShapePalette& pal, const ShapeBands& b) {
  float curtains = p[0], sway = p[1];
  float x = px.x, y = px.y;
  float warp = hfbmOff(x * 1.4f, y * 0.6f, 2, fr.off[0]) - 0.5f;
  float column = x * curtains + warp * (0.8f + sway * 2.4f);
  float fold = hfbmOff(column, y * 0.3f, 3, fr.off[1]);
  float sheet = smoothstepf(0.26f, 0.62f, fold);
  float streak = 0.78f + 0.22f * hnoiseT<float>(x * 22.0f + warp * 6.0f, 0, fr.f[0], fr.i[0]);
  float hem = 0.7f - b.bass * 0.2f;
  float hang = 1.0f - smoothstepf(hem - 0.4f, hem + 0.35f, y);
  float bright = 0.78f + 0.5f * b.bass;
  float sky = 0.07f + 0.04f * (1.0f - y);
  float v = clampf(sheet * streak * hang * bright + sky, 0.0f, 1.0f);
  Col c = samplePal(pal, 0.3f + fold * 0.3f + (1.0f - y) * 0.18f);
  return {c.r * v, c.g * v, c.b * v};
}

Col fireflies(const ShapePixel& px, const ShapeFrame& fr, const float* p,
              const ShapePalette& pal, const ShapeBands& b) {
  float glowParam = p[0];
  float awakeLimit = 0.34f + b.hi * 0.7f;
  float r2 = glowParam * glowParam;
  float inv1 = 1.0f / r2, inv2 = 1.0f / (r2 * 0.1f);
  float cut = r2 * 20.0f;  // exp(-20) beyond this
  float light = 0.0f;
  for (int i = 0; i < kFireflyCount; i++) {
    const float* q = fr.tab + i * 4;
    float awake = clampf((awakeLimit - q[3]) * 12.0f, 0.0f, 1.0f);
    if (awake > 0.0f) {
      float dx = px.x - q[0], dy = px.y - q[1];
      float d2 = dx * dx + dy * dy;
      if (d2 < cut) {
        float shine = std::exp(-d2 * inv1) * 0.75f + std::exp(-d2 * inv2) * 0.55f;
        light += shine * q[2] * awake;
      }
    }
  }
  float mist = 0.1f + 0.08f * hfbmOff(px.x * 2.5f, px.y * 2.5f, 2, fr.off[0]);
  Col night = samplePal(pal, 0.55f);
  static const Col lamp = hsvJs(0.15f, 0.7f, 1.0f);
  float lum = clampf(light, 0.0f, 1.0f);
  return {night.r * mist + lamp.r * lum, night.g * mist + lamp.g * lum,
          night.b * mist + lamp.b * lum};
}

Col risingEmbers(const ShapePixel& px, const ShapeFrame& fr, const float* p,
                 const ShapePalette&, const ShapeBands& b) {
  float height = p[0], flicker = p[1];
  float x = px.x, y = px.y;
  float rise = hfbmOff(x * 3.0f, y * 2.6f, 3, fr.off[0]);
  float above = 1.0f - y;
  float ht = height * (1.0f + b.bass * 0.5f);
  float heat = clampf(1.0f - above / ht, 0.0f, 1.0f);
  float flame = clampf(heat * 1.3f + (rise - 0.5f) * (0.5f + flicker) * 1.4f * (0.35f + heat),
                       0.0f, 1.0f);
  float crown = 1.0f - smoothstepf(ht, ht + 0.22f, above);
  float f = flame * crown;
  int col = satInt(std::floor(x * 16.0f));
  col = col < 0 ? 0 : col > 16 ? 16 : col;
  const float* e = fr.tab + col * 3;
  float ex = x - e[0], ey = y - e[1];
  float ed = ex * ex + ey * ey;
  float ember = 0.0f;
  if (ed < 0.0036f) ember = std::exp(-ed / 0.00018f) * e[2];  // exp(-20) beyond this
  float glowFloor = 0.05f * smoothstepf(0.0f, 0.5f, above);
  float v = clampf(f + ember + glowFloor, 0.0f, 1.0f);
  return hsvJs(0.01f + 0.1f * std::pow(v, 1.5f), 1.0f - 0.3f * std::pow(v, 3.0f),
               std::pow(v, 1.1f));
}

Col kaleidoFlow(const ShapePixel& px, const ShapeFrame& fr, const float* p,
                const ShapePalette& pal, const ShapeBands& b) {
  float scale = p[1];
  int pairs = roundi(p[0] / 2.0f) > 2 ? roundi(p[0] / 2.0f) : 2;
  int n = pairs * 2;
  float wedge = kTauF / (float)n;
  float r = px.r;
  float spot = px.a * (float)n;
  float slice = std::floor(spot);
  float inner = spot - slice;
  float mirrored = (((int)slice % 2) + 2) % 2 == 1 ? 1.0f - inner : inner;
  float fa = mirrored * wedge;
  float fx = std::cos(fa) * r * scale;
  float fy = std::sin(fa) * r * scale;
  float warp = hfbmOff(fx * 1.3f, fy * 1.3f, 2, fr.off[0]);
  float field = hfbmOff(fx + warp * 1.4f, fy + warp * 1.4f, 3, fr.off[1]);
  float body = smoothstepf(0.32f - b.mid * 0.1f, 0.68f, field);
  float val = 0.2f + (0.6f + 0.22f * b.mid) * body;
  float sat = 0.62f + 0.38f * b.mid;
  Col c = samplePal(pal, field * 1.1f + r * 0.35f);
  float lum = (c.r + c.g + c.b) / 3.0f;
  float vignette = 1.0f - 0.35f * smoothstepf(0.35f, 0.75f, r);
  return {mixf(lum, c.r, sat) * val * vignette, mixf(lum, c.g, sat) * val * vignette,
          mixf(lum, c.b, sat) * val * vignette};
}

Col breathingMandala(const ShapePixel& px, const ShapeFrame& fr, const float* p,
                     const ShapePalette& pal, const ShapeBands& b) {
  int n = roundi(p[0]) > 3 ? roundi(p[0]) : 3;
  float rings = p[1];
  float r = px.r;
  float spot = px.a * (float)n;
  float local = spot - std::floor(spot);
  float lag = std::sin(fr.f[0] - px.a * kTauF);
  float sway = lag * 0.5f;
  float lobe = 0.5f + 0.5f * std::cos((local - 0.5f) * kTauF);
  float ringsV = 0.5f + 0.5f * std::sin(r * rings * kTauF - 1.2f + sway);
  float petalMod = std::pow(lobe, 0.6f + r * 2.0f);
  float form = mixf(ringsV, ringsV * petalMod, 0.6f);
  float inhale = 0.5f + 0.5f * lag;
  float depth = 0.3f + b.bass * 0.5f;
  float breathe = 1.0f - depth * (1.0f - inhale);
  float rim = 1.0f - 0.5f * smoothstepf(0.45f, 0.75f, r);
  float core = std::exp(-r * r * 40.0f) * 0.35f;
  float v = clampf((0.2f + 0.8f * form) * breathe * rim + core, 0.0f, 1.0f);
  Col c = samplePal(pal, 0.08f + r * 0.8f + (0.5f + 0.5f * std::cos(px.a * kTauF)) * 0.12f);
  return {c.r * v, c.g * v, c.b * v};
}

Col rainOnWater(const ShapePixel& px, const ShapeFrame& fr, const float*,
                const ShapePalette& pal, const ShapeBands& b) {
  float level = maxf(b.bass, maxf(b.mid, b.hi));
  float activity = 0.35f + level * 0.65f;
  int slotCount = fr.i[0];
  float wet = 0.0f;
  for (int i = 0; i < kRainSlots && i < slotCount; i++) {
    const float* q = fr.tab + i * 8;
    float live = clampf((activity - q[6]) * 8.0f, 0.0f, 1.0f);
    if (live > 0.0f) {
      float dx = px.x - q[0], dy = px.y - q[1];
      float d = std::sqrt(dx * dx + dy * dy);
      float e1 = (d - q[2]) * q[4];
      float e2 = (d - q[3]) * q[4];
      float a1 = e1 * e1, a2 = e2 * e2;
      if (a1 < 20.0f || a2 < 20.0f) {  // exp(-20) beyond this
        wet += (std::exp(-a1) + std::exp(-a2) * 0.45f) * q[5] * live;
      }
    }
  }
  float calm = hfbmOff(px.x * 3.0f, px.y * 3.0f, 2, fr.off[0]);
  float base = 0.17f + 0.1f * calm;
  Col water = samplePal(pal, 0.55f + calm * 0.15f);
  Col crest = samplePal(pal, 0.72f);
  float lit = clampf(wet * (0.55f + 0.6f * level), 0.0f, 1.0f);
  return {water.r * base + crest.r * lit * 0.9f, water.g * base + crest.g * lit * 0.9f,
          water.b * base + crest.b * lit * 0.9f};
}

}  // namespace

// ── Public: hash ────────────────────────────────────────────────────────────

uint32_t shapeLowbias32(uint32_t x) { return lowbias(x); }

double shapeHrand(double seed) {
  return (double)lowbias((uint32_t)toInt32Wrap(std::floor(seed * 1024.0 + 0.5))) / 4294967296.0;
}

float shapeHnoise(float x, float y) { return hnoiseT<float>(x, 0, y, 0); }
float shapeHfbm(float x, float y, int octaves) { return hfbmT<float>(x, y, octaves); }
double shapeHnoiseD(double x, double y) { return hnoiseT<double>(x, 0, y, 0); }
double shapeHfbmD(double x, double y, int octaves) { return hfbmT<double>(x, y, octaves); }

// ── Public: tables ──────────────────────────────────────────────────────────

uint8_t shapePatternIdFromName(const char* name) {
  if (!name) return kShapePatternInvalid;
  for (uint8_t i = 0; i < kShapePatternCount; i++) {
    if (std::strcmp(name, kPatterns[i].name) == 0) return i;
  }
  return kShapePatternInvalid;
}

const char* shapePatternName(uint8_t id) {
  return id < kShapePatternCount ? kPatterns[id].name : nullptr;
}

uint8_t shapePatternParamCount(uint8_t id) { return id < kShapePatternCount ? kShapeParamCount : 0; }
const char* shapePatternParamName(uint8_t id, uint8_t i) {
  return id < kShapePatternCount && i < kShapeParamCount ? kPatterns[id].paramName[i] : nullptr;
}
float shapePatternParamDefault(uint8_t id, uint8_t i) {
  return id < kShapePatternCount && i < kShapeParamCount ? kPatterns[id].def[i] : 0.0f;
}
float shapePatternParamMin(uint8_t id, uint8_t i) {
  return id < kShapePatternCount && i < kShapeParamCount ? kPatterns[id].lo[i] : 0.0f;
}
float shapePatternParamMax(uint8_t id, uint8_t i) {
  return id < kShapePatternCount && i < kShapeParamCount ? kPatterns[id].hi[i] : 0.0f;
}

void shapeResolveParams(uint8_t id, const float* params, uint8_t count,
                        float out[kShapeParamCount]) {
  for (uint8_t i = 0; i < kShapeParamCount; i++) {
    out[i] = (params && i < count) ? params[i] : shapePatternParamDefault(id, i);
  }
}

ShapePixel shapePixelFromXY(float x, float y) {
  float dx = x - 0.5f, dy = y - 0.5f;
  ShapePixel px;
  px.x = x; px.y = y;
  px.r = std::sqrt(dx * dx + dy * dy);
  px.a = fractf(std::atan2(dy, dx) / kTauF + 0.5f);
  return px;
}

ShapePixel shapePixelFromU16(uint16_t x, uint16_t y) {
  return shapePixelFromXY((float)x / 65535.0f, (float)y / 65535.0f);
}

void shapePaletteFromRgb8(ShapePalette& palette, const uint8_t* rgb8, uint8_t count) {
  std::memset(&palette, 0, sizeof(palette));
  if (!rgb8 || count == 0) { palette.count = 1; return; }
  if (count > kShapePaletteMax) count = kShapePaletteMax;
  palette.count = count;
  for (uint8_t i = 0; i < count; i++) {
    for (int c = 0; c < 3; c++) palette.rgb[i][c] = (float)rgb8[i * 3 + c] / 255.0f;
  }
}

// ── Public: prepare ─────────────────────────────────────────────────────────

void shapePrepare(uint8_t id, double t, const float* params, uint8_t paramCount,
                  ShapeFrame& fr) {
  std::memset(&fr, 0, sizeof(fr));
  fr.id = id;
  float p[kShapeParamCount];
  shapeResolveParams(id, params, paramCount, p);
  auto reduce = [](double radians) { return (float)std::fmod(radians, kTauD); };

  switch (id) {
    case kShapePetalBloom:
      fr.f[0] = reduce(t * 0.06 * kWaveK);
      break;
    case kShapeSpiralGalaxy:
      fr.f[0] = reduce(t * 0.035 * kWaveK);
      fr.f[1] = reduce(t * 0.5);
      break;
    case kShapeRingTide: {
      double T = t * 0.09;
      double Ti = std::floor(T);
      fr.f[0] = (float)(T - Ti);
      fr.i[0] = toInt32Wrap(Ti);
      for (int k = 0; k < kRingTable; k++) {
        double ringId = (double)(k - 1) - Ti;
        fr.tab[k] = (float)(0.7 + 0.3 * shapeHrand(ringId * 3.7));
        fr.tab[kRingTable + k] = (float)fractd(ringId * 0.03);
      }
      break;
    }
    case kShapeInterference: {
      double wander = p[1];
      fr.f[0] = (float)(0.5 + wander * std::sin(t * 0.07 + 0.4));
      fr.f[1] = (float)(0.5 + wander * std::sin(t * 0.053 + 1.9));
      fr.f[2] = (float)(0.5 + wander * std::sin(t * 0.061 + 3.1));
      fr.f[3] = (float)(0.5 + wander * std::cos(t * 0.047));
      fr.f[4] = reduce(t * 0.5);
      break;
    }
    case kShapeAuroraVeil: {
      makeOffset(t * 0.025, -t * 0.018, fr.off[0]);
      makeOffset(t * 0.02, -t * 0.015, fr.off[1]);
      double Te = t * 0.04;
      double fe = std::floor(Te);
      fr.f[0] = (float)(Te - fe);
      fr.i[0] = toInt32Wrap(fe);
      break;
    }
    case kShapeFireflies: {
      double drift = p[1];
      makeOffset(t * 0.02, -t * 0.015, fr.off[0]);
      for (int i = 0; i < kFireflyCount; i++) {
        double rank = fractd(i * 0.618034 + 0.11);
        double s = i * 7.31 + 1.7;
        double f1 = 0.035 + 0.05 * shapeHrand(s + 1.0);
        double f2 = 0.03 + 0.05 * shapeHrand(s + 2.0);
        double ph1 = kTauD * shapeHrand(s + 3.0);
        double ph2 = kTauD * shapeHrand(s + 4.0);
        double pxp = 0.5 + 0.4 * std::sin(t * f1 * drift + ph1) +
                     0.08 * std::sin(t * f2 * 3.1 * drift + ph2);
        double pyp = 0.5 + 0.4 * std::sin(t * f2 * drift + ph2) +
                     0.08 * std::sin(t * f1 * 2.7 * drift + ph1);
        double pulse = smoothstepd(0.15, 0.85, waveD(t * (0.07 + 0.08 * f1 * 10.0) + ph1));
        float* q = fr.tab + i * 4;
        q[0] = (float)pxp; q[1] = (float)pyp;
        q[2] = (float)(0.3 + 0.7 * pulse);
        q[3] = (float)rank;
      }
      break;
    }
    case kShapeRisingEmbers: {
      makeOffset(0.4 * std::sin(t * 0.11), t * 0.32, fr.off[0]);
      const EmberColumns& cols = emberColumns();
      for (int c = 0; c < kEmberColumnCount; c++) {
        double eh = cols.eh[c];
        double lifeT = fractd(t * (0.025 + 0.03 * eh) + eh * 9.0);
        float* e = fr.tab + c * 3;
        e[0] = (float)((c + 0.5 + 0.3 * std::sin(t * 0.35 + eh * 20.0)) / 16.0);
        e[1] = (float)(1.0 - lifeT * 0.9);
        e[2] = (float)((1.0 - lifeT) * 0.85);
      }
      break;
    }
    case kShapeKaleidoFlow:
      makeOffset(-t * 0.03, t * 0.025, fr.off[0]);
      makeOffset(t * 0.02, -t * 0.015, fr.off[1]);
      break;
    case kShapeBreathingMandala:
      fr.f[0] = reduce(t * 0.2);
      break;
    case kShapeRainOnWater: {
      double ring = p[1];
      fr.i[0] = roundi(p[0]);
      makeOffset(t * 0.02, -t * 0.017, fr.off[0]);
      for (int i = 0; i < kRainSlots; i++) {
        double period = 6.5 + i * 1.3;
        double clock = t / period + i * 0.37;
        double cycle = std::floor(clock);
        double age = clock - cycle;
        double seed = cycle * 17.13 + i * 3.7;
        double front = age * 0.5;
        double w = ring * (0.7 + age);
        float* q = fr.tab + i * 8;
        q[0] = (float)(0.12 + 0.76 * shapeHrand(seed));
        q[1] = (float)(0.12 + 0.76 * shapeHrand(seed + 1.3));
        q[2] = (float)front;
        q[3] = (float)(front * 0.62);
        q[4] = (float)(1.0 / w);
        q[5] = (float)std::pow(1.0 - age, 1.6);
        q[6] = i == 0 ? 0.0f : (float)shapeHrand(seed + 2.9);
      }
      break;
    }
    default:
      break;
  }
}

// ── Public: render ──────────────────────────────────────────────────────────

ShapeRgb shapeRender(uint8_t id, const ShapePixel& px, const ShapeFrame& fr, const float* p,
                     const ShapePalette& pal, const ShapeBands& b) {
  Col c;
  switch (id) {
    case kShapePetalBloom: c = petalBloom(px, fr, p, pal, b); break;
    case kShapeSpiralGalaxy: c = spiralGalaxy(px, fr, p, pal, b); break;
    case kShapeRingTide: c = ringTide(px, fr, p, pal, b); break;
    case kShapeInterference: c = interference(px, fr, p, pal, b); break;
    case kShapeAuroraVeil: c = auroraVeil(px, fr, p, pal, b); break;
    case kShapeFireflies: c = fireflies(px, fr, p, pal, b); break;
    case kShapeRisingEmbers: c = risingEmbers(px, fr, p, pal, b); break;
    case kShapeKaleidoFlow: c = kaleidoFlow(px, fr, p, pal, b); break;
    case kShapeBreathingMandala: c = breathingMandala(px, fr, p, pal, b); break;
    case kShapeRainOnWater: c = rainOnWater(px, fr, p, pal, b); break;
    default: return {0, 0, 0};
  }
  return {toByte(c.r), toByte(c.g), toByte(c.b)};
}

}  // namespace lightweaver
