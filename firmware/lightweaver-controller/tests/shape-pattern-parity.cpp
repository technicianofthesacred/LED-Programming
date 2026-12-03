// Host side of shape-pattern-parity.mjs. Modes (first argument):
//   --meta     print every pattern's name and @param table
//   --hash     stdin lines "low N" | "rand S" | "randd S" | "noise X Y" | "noised X Y"
//              | "fbm X Y O" | "fbmd X Y O"; prints one %.17g result per line
//   --cases    stdin lines "id t b0 b1 b2 p0 p1 n r g b ..." (n palette entries,
//              0-255 ints); prints one line of hex rgb bytes for a 24 x 24 grid
//   --selftest ShapeFrame is independent of sound; exits non-zero on failure
//   --bench    1500 pixels x 300 frames per pattern, prints us per pixel
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "LightweaverShapePatterns.h"

using namespace lightweaver;

namespace {

constexpr int kGrid = 24;

// Same expression as the Node side: u16 = round(i / 23 * 65535).
uint16_t quantise(int i) { return (uint16_t)std::floor(i / 23.0 * 65535.0 + 0.5); }

int runMeta() {
  for (uint8_t id = 0; id < kShapePatternCount; id++) {
    std::printf("%s", shapePatternName(id));
    for (uint8_t i = 0; i < shapePatternParamCount(id); i++) {
      std::printf(" %s %.9g %.9g %.9g", shapePatternParamName(id, i),
                  shapePatternParamDefault(id, i), shapePatternParamMin(id, i),
                  shapePatternParamMax(id, i));
    }
    std::printf("\n");
  }
  return 0;
}

int runHash() {
  char line[512];
  while (std::fgets(line, sizeof line, stdin)) {
    char op[16];
    double a = 0, b = 0;
    int o = 0;
    char* rest = line;
    if (std::sscanf(line, "%15s", op) != 1) continue;
    rest = std::strchr(line, ' ');
    if (!rest) continue;
    double r = 0;
    if (!std::strcmp(op, "low")) {
      std::printf("%u\n", shapeLowbias32((uint32_t)std::strtoull(rest, nullptr, 10)));
      continue;
    } else if (!std::strcmp(op, "rand")) {
      a = std::strtod(rest, nullptr);
      r = shapeHrand(a);
    } else if (!std::strcmp(op, "noise") || !std::strcmp(op, "noised")) {
      std::sscanf(rest, "%lf %lf", &a, &b);
      r = op[5] == 'd' ? shapeHnoiseD(a, b) : (double)shapeHnoise((float)a, (float)b);
    } else if (!std::strcmp(op, "fbm") || !std::strcmp(op, "fbmd")) {
      std::sscanf(rest, "%lf %lf %d", &a, &b, &o);
      r = op[3] == 'd' ? shapeHfbmD(a, b, o) : (double)shapeHfbm((float)a, (float)b, o);
    } else {
      return 2;
    }
    std::printf("%.17g\n", r);
  }
  return 0;
}

int runCases() {
  std::string line;
  char buffer[4096];
  while (std::fgets(buffer, sizeof buffer, stdin)) {
    char* cursor = buffer;
    auto number = [&]() { char* end; double v = std::strtod(cursor, &end); cursor = end; return v; };
    uint8_t id = (uint8_t)number();
    double t = number();
    ShapeBands bands{(float)number(), (float)number(), (float)number()};
    float params[kShapeParamCount] = {(float)number(), (float)number()};
    int n = (int)number();
    uint8_t rgb[kShapePaletteMax * 3] = {};
    for (int i = 0; i < n * 3 && i < (int)sizeof rgb; i++) rgb[i] = (uint8_t)number();
    ShapePalette palette;
    shapePaletteFromRgb8(palette, rgb, (uint8_t)n);
    ShapeFrame frame;
    shapePrepare(id, t, params, kShapeParamCount, frame);
    std::string out;
    out.reserve(kGrid * kGrid * 6 + 1);
    static const char* hex = "0123456789abcdef";
    for (int j = 0; j < kGrid; j++) {
      for (int i = 0; i < kGrid; i++) {
        ShapePixel px = shapePixelFromU16(quantise(i), quantise(j));
        ShapeRgb c = shapeRender(id, px, frame, params, palette, bands);
        for (uint8_t v : {c.r, c.g, c.b}) { out += hex[v >> 4]; out += hex[v & 15]; }
      }
    }
    std::printf("%s\n", out.c_str());
  }
  return 0;
}

int runSelfTest() {
  int failures = 0;
  ShapePalette palette;
  const uint8_t rgb[9] = {255, 59, 107, 255, 179, 71, 76, 201, 240};
  shapePaletteFromRgb8(palette, rgb, 3);
  for (uint8_t id = 0; id < kShapePatternCount; id++) {
    for (double t : {0.0, 7.3, 61.0, 3600.0, 250000.0}) {
      // The API takes no bands, so a frame cannot depend on them. Prove the
      // other half: preparing twice gives identical bytes, and rendering with
      // loud and silent bands leaves the frame untouched.
      ShapeFrame a, b, c;
      std::memset(&a, 0xA5, sizeof a);  // junk in padding must not leak through
      std::memset(&b, 0x5A, sizeof b);
      shapePrepare(id, t, nullptr, 0, a);
      shapePrepare(id, t, nullptr, 0, b);
      if (std::memcmp(&a, &b, sizeof a) != 0) { std::printf("frame not reproducible: %u t=%g\n", id, t); failures++; }
      float p[kShapeParamCount];
      shapeResolveParams(id, nullptr, 0, p);
      ShapePixel px = shapePixelFromU16(20000, 41000);
      c = a;
      shapeRender(id, px, a, p, palette, ShapeBands{0, 0, 0});
      shapeRender(id, px, a, p, palette, ShapeBands{1, 1, 1});
      if (std::memcmp(&a, &c, sizeof a) != 0) { std::printf("render changed frame: %u t=%g\n", id, t); failures++; }
    }
  }
  if (shapePatternIdFromName("petal-bloom") != kShapePetalBloom ||
      shapePatternIdFromName("rain-on-water") != kShapeRainOnWater ||
      shapePatternIdFromName("shape-petal-bloom") != kShapePatternInvalid ||
      shapePatternIdFromName(nullptr) != kShapePatternInvalid) {
    std::printf("name table wrong\n"); failures++;
  }
  ShapeRgb none = shapeRender(200, shapePixelFromXY(0.5f, 0.5f), ShapeFrame{}, nullptr, palette, ShapeBands{});
  if (none.r || none.g || none.b) { std::printf("unknown id not black\n"); failures++; }
  std::printf("selftest %s\n", failures ? "FAILED" : "ok");
  return failures ? 1 : 0;
}

int runBench() {
  constexpr int kPixels = 1500, kFrames = 300;
  static ShapePixel pixels[kPixels];
  for (int i = 0; i < kPixels; i++) {
    // A scattered fill of the unit square, deterministic.
    uint32_t h = shapeLowbias32((uint32_t)i * 2654435761u + 1);
    uint32_t g = shapeLowbias32(h + 77);
    pixels[i] = shapePixelFromU16((uint16_t)(h >> 16), (uint16_t)(g >> 16));
  }
  ShapePalette palette;
  const uint8_t rgb[15] = {255, 59, 107, 255, 179, 71, 255, 243, 160, 76, 201, 240, 114, 9, 183};
  shapePaletteFromRgb8(palette, rgb, 5);
  const ShapeBands bands[2] = {{0, 0, 0}, {0.6f, 0.6f, 0.6f}};
  std::printf("%-20s %12s %12s\n", "pattern", "us/px quiet", "us/px loud");
  uint64_t sink = 0;
  for (uint8_t id = 0; id < kShapePatternCount; id++) {
    double result[2] = {};
    for (int bandIndex = 0; bandIndex < 2; bandIndex++) {
      float p[kShapeParamCount];
      shapeResolveParams(id, nullptr, 0, p);
      ShapeFrame frame;
      auto start = std::chrono::steady_clock::now();
      for (int f = 0; f < kFrames; f++) {
        shapePrepare(id, 1000.0 + f / 30.0, p, kShapeParamCount, frame);
        for (int i = 0; i < kPixels; i++) {
          ShapeRgb c = shapeRender(id, pixels[i], frame, p, palette, bands[bandIndex]);
          sink += c.r + c.g * 3u + c.b * 7u;
        }
      }
      double us = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - start).count();
      result[bandIndex] = us / ((double)kPixels * kFrames);
    }
    std::printf("%-20s %12.3f %12.3f\n", shapePatternName(id), result[0], result[1]);
  }
  std::printf("(checksum %llu; host CPU, not ESP32-S3)\n", (unsigned long long)sink);
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  std::string mode = argc > 1 ? argv[1] : "";
  if (mode == "--meta") return runMeta();
  if (mode == "--hash") return runHash();
  if (mode == "--cases") return runCases();
  if (mode == "--selftest") return runSelfTest();
  if (mode == "--bench") return runBench();
  std::fprintf(stderr, "usage: shape-pattern-parity (--meta|--hash|--cases|--selftest|--bench)\n");
  return 2;
}
