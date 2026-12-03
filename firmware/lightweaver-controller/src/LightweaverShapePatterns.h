#pragma once

// Native port of "Pattern pack 1" (lightweaver/src/lib/patternPack.js): ten
// patterns that depend on where a light sits in the piece (x, y, radius,
// angle), not on its place along a strip.
//
// Arduino-free on purpose (<cmath>, <cstdint>, <cstring> only) so the host
// parity test (tests/shape-pattern-parity.mjs) needs no stubs.
//
// Numeric contract
//  - Hashing (lowbias32, hrand, hnoise, hfbm) is bit-exact in its integer
//    stage with the JS builtins in patterns.js. The floating stage is float
//    for per-pixel work (the ESP32-S3 has a single-precision FPU) and double
//    only inside shapePrepare and the double test entry points.
//  - Every time term is computed once per frame in double from tSeconds and
//    reduced (mod 2*pi for sine arguments, integer + fraction for noise
//    coordinates) before it becomes a float, so a card that has run for days
//    draws the same picture as the preview at the same t.
//  - Sound (ShapeBands) never enters shapePrepare, so it can never change
//    speed: the ShapeFrame is a function of (id, t, params) only.
//  - ShapePixel.x/.y are 0..1 as the normalised position table gives them.
//    The embers and galaxy cell tables assume that range (indexes are
//    clamped outside it).
//  - shapePrepare and shapeRender must be given the same params for a frame.

#include <cstdint>

namespace lightweaver {

constexpr uint8_t kShapePatternCount = 10;
constexpr uint8_t kShapePatternInvalid = 0xFF;
constexpr uint8_t kShapeParamCount = 2;
constexpr uint8_t kShapePaletteMax = 8;

enum ShapePatternId : uint8_t {
  kShapePetalBloom = 0,
  kShapeSpiralGalaxy,
  kShapeRingTide,
  kShapeInterference,
  kShapeAuroraVeil,
  kShapeFireflies,
  kShapeRisingEmbers,
  kShapeKaleidoFlow,
  kShapeBreathingMandala,
  kShapeRainOnWater,
};

struct ShapeBands { float bass, mid, hi; };          // each 0..1
struct ShapePixel { float x, y, r, a; };             // r, a as JS polar(): a is 0..1
struct ShapeRgb { uint8_t r, g, b; };

// Up to 8 colours, 0..1 per channel, sampled exactly like JS samplePalette.
struct ShapePalette {
  float rgb[kShapePaletteMax][3];
  uint8_t count;
};

// Noise-coordinate offset for one hfbm call, one entry per octave: the octave's
// time offset split into an integer part (exact in the hash) and a fraction.
struct ShapeOctaveOffset {
  int32_t xi[4];
  int32_t yi[4];
  float xf[4];
  float yf[4];
};

// Per-frame terms. Plain data, no pointers; two frames prepared from the same
// (id, t, params) are byte-identical (the whole struct is zeroed first).
struct ShapeFrame {
  uint8_t id;
  uint8_t reserved[3];
  float f[8];
  int32_t i[4];
  ShapeOctaveOffset off[2];
  float tab[128];
};

// Pattern ids are the pack ids without the "shape-" prefix ("petal-bloom").
// Returns kShapePatternInvalid for an unknown name.
uint8_t shapePatternIdFromName(const char* name);
const char* shapePatternName(uint8_t id);

// The pattern's @param list in order. Every pack pattern has two.
uint8_t shapePatternParamCount(uint8_t id);
const char* shapePatternParamName(uint8_t id, uint8_t index);
float shapePatternParamDefault(uint8_t id, uint8_t index);
float shapePatternParamMin(uint8_t id, uint8_t index);
float shapePatternParamMax(uint8_t id, uint8_t index);

// x, y 0..1 -> x, y, radius and angle around (0.5, 0.5), as JS polar().
ShapePixel shapePixelFromXY(float x, float y);
// Position table entry (value / 65535); 0xFFFF,0xFFFF means inactive and is
// the caller's to skip.
ShapePixel shapePixelFromU16(uint16_t x, uint16_t y);

// rgb8 is count * 3 bytes (r,g,b). count 0 gives one black entry.
void shapePaletteFromRgb8(ShapePalette& palette, const uint8_t* rgb8, uint8_t count);

// Fills out[kShapeParamCount] from params (null or shorter is fine): missing
// entries take the pattern's defaults. shapeRender reads exactly this many
// params, so resolve once per frame and pass the result to both calls.
void shapeResolveParams(uint8_t id, const float* params, uint8_t count,
                        float out[kShapeParamCount]);

// tSeconds >= 0 (seconds of pattern clock). Missing params take defaults.
void shapePrepare(uint8_t id, double tSeconds, const float* params, uint8_t paramCount,
                  ShapeFrame& frame);

// 0-255 per channel, rounded the way evalPixel does. An unknown id is black.
// params must hold kShapeParamCount entries (see shapeResolveParams).
ShapeRgb shapeRender(uint8_t id, const ShapePixel& pixel, const ShapeFrame& frame,
                     const float* params, const ShapePalette& palette,
                     const ShapeBands& bands);

// Portable hash. The double entry points are the exact JS algorithm in double
// (used by the test vectors); the float ones are what the renderer uses.
uint32_t shapeLowbias32(uint32_t x);
double shapeHrand(double seed);
float shapeHnoise(float x, float y);
float shapeHfbm(float x, float y, int octaves);
double shapeHnoiseD(double x, double y);
double shapeHfbmD(double x, double y, int octaves);

}  // namespace lightweaver
