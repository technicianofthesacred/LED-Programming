#include "LightweaverPatterns.h"
#include "LightweaverColorJourney.h"
#include "LightweaverShapeMap.h"
#include "LightweaverShapePatterns.h"
#include "LightweaverSoundLevels.h"

#include <cmath>
#include "LightweaverBreathe.h"
#include "LightweaverWarmFade.h"

static inline uint32_t scaleTime(uint32_t now, float speed) {
  if (speed <= 0.0f) return now;
  // Fixed-point Q10 scaling. The previous float path (`float(now) * speed`)
  // degraded with uptime: a 24-bit mantissa quantizes animation time into
  // visible steps after days of millis(), and float->uint32 conversion
  // overflows (UB) at speed > 1 once now * speed exceeds 2^32. The 64-bit
  // integer multiply is exact and truncating to 32 bits wraps modularly,
  // which is safe because callers only use t in modulo / phase arithmetic.
  uint32_t speedQ10 = static_cast<uint32_t>(speed * 1024.0f + 0.5f);
  if (speedQ10 == 0) speedQ10 = 1;
  return static_cast<uint32_t>((static_cast<uint64_t>(now) * speedQ10) >> 10);
}

// The clock every animation runs on. When the caller integrates speed into a
// per-zone clock (see PatternModifiers::patternClockMs) that clock IS the
// answer, and changing speed changes how fast the pattern runs from here on.
// Without one, fall back to scaling uptime — correct only while speed is fixed.
static inline uint32_t patternClock(uint32_t now, const PatternModifiers& mods) {
  if (mods.hasPatternClock) return mods.patternClockMs;
  return scaleTime(now, mods.speed);
}

static inline uint8_t shiftHue(uint8_t base, int16_t shift) {
  int16_t v = int16_t(base) + shift;
  while (v < 0) v += 256;
  while (v > 255) v -= 256;
  return static_cast<uint8_t>(v);
}

// ── Smooth slow motion ──────────────────────────────────────────────────────
// The built-in patterns step their phase as `t / N` in whole units. At a slow
// Speed that unit arrives only every few frames, and since every LED shares
// the same clock the whole strip ticks forward at once: smooth motion turns
// into a slideshow. These helpers keep the fraction of the step and blend
// toward the next one, so a slow look glides instead of ticking. At a whole
// step (fraction 0) each one returns exactly the old value.

// Q8 time phase: the high byte is exactly the old `uint8_t(t / divisor)`; the
// low byte is how far the clock has come toward the next step.
static inline uint16_t timePhase16(uint32_t t, uint32_t divisor) {
  return static_cast<uint16_t>((static_cast<uint64_t>(t) << 8) / divisor);
}

static inline uint8_t stepFraction(uint32_t t, uint32_t divisor) {
  return static_cast<uint8_t>(((t % divisor) << 8) / divisor);
}

// sin8 of a Q8 phase, interpolated between the two neighbouring steps.
static inline uint8_t sinFine8(uint16_t phase16) {
  const uint8_t whole = static_cast<uint8_t>(phase16 >> 8);
  const int16_t a = sin8(whole);
  const int16_t b = sin8(static_cast<uint8_t>(whole + 1));
  return static_cast<uint8_t>(a + (((b - a) * int16_t(phase16 & 0xff) + 128) >> 8));
}

static inline uint8_t mixChannelQ8(uint8_t a, uint8_t b, uint8_t amount) {
  return static_cast<uint8_t>(int16_t(a) + (((int16_t(b) - int16_t(a)) * amount + 128) >> 8));
}

// Linear mix with amount 0 returning `a` exactly.
static inline CRGB mixRgbQ8(const CRGB& a, const CRGB& b, uint8_t amount) {
  if (amount == 0) return a;
  return CRGB(mixChannelQ8(a.r, b.r, amount), mixChannelQ8(a.g, b.g, amount),
              mixChannelQ8(a.b, b.b, amount));
}

// A CHSV colour whose hue is Q8: mixes the two neighbouring whole hues.
static inline CRGB hsvFine(uint16_t hue16, uint8_t saturation, uint8_t value) {
  const uint8_t whole = static_cast<uint8_t>(hue16 >> 8);
  const CRGB a = CHSV(whole, saturation, value);
  if ((hue16 & 0xff) == 0) return a;
  const CRGB b = CHSV(static_cast<uint8_t>(whole + 1), saturation, value);
  return mixRgbQ8(a, b, static_cast<uint8_t>(hue16 & 0xff));
}

static inline uint16_t shiftHue16(uint16_t hue16, int16_t shift) {
  return static_cast<uint16_t>(hue16 + static_cast<uint16_t>(shift * 256));
}

static constexpr uint8_t LW_DEFAULT_CUSTOM_HUE = 32;
static constexpr uint8_t LW_DEFAULT_CUSTOM_SATURATION = 230;

// Drift hue in Q8 (high byte = hue): the whole wheel used to step one hue at a
// time, all LEDs together, which at a slow Speed read as a visible tick.
static uint16_t resolveDriftHue16(uint32_t t, const PatternModifiers& mods) {
  uint8_t lo = mods.driftHueMin;
  uint8_t hi = mods.driftHueMax;
  uint16_t span;
  if (hi >= lo) span = uint16_t(hi - lo);
  else span = uint16_t(255 - lo + hi + 1);
  if (span == 0) return uint16_t(lo) << 8;

  uint32_t period = max<uint32_t>(2000, span * 80);
  uint32_t phase = t % (period * 2);
  uint32_t stepQ8;
  if (phase < period) stepQ8 = uint32_t((uint64_t(phase) * span * 256U) / period);
  else stepQ8 = uint32_t(span) * 256U - uint32_t((uint64_t(phase - period) * span * 256U) / period);
  return static_cast<uint16_t>((uint32_t(lo) << 8) + stepQ8);
}

// Exact RGB -> HSV and its exact inverse, both on FastLED's 0-255 hue wheel.
//
// Was: `rgb2hsv_approximate()` in, `leds[i] = hsv` (i.e. hsv2rgb_rainbow) out.
// Neither is invertible, and the rainbow ramp is a different set of colors than
// the pattern just produced, so the pair recolored every pixel by 30-54 units
// (0-255) even at zero shift. Since the whole post-pass is skipped when hue and
// saturation sit exactly on their defaults, that entire recolor landed on the
// FIRST notch either control moved: a 44-unit lurch, then about 1 unit over the
// next thirty notches. The controls felt broken because they were.
//
// With an exact pair, zero shift is a true no-op and a shift rotates the
// pattern's own colors. The Studio preview uses the same math so the screen
// still matches the strip (lightweaver/src/lib/previewColorModifiers.js).
struct LwExactHsv {
  uint8_t hue;
  uint8_t saturation;
  uint8_t value;
};

static LwExactHsv rgbToExactHsv(const CRGB& color) {
  const uint8_t maximum = max(color.r, max(color.g, color.b));
  const uint8_t minimum = min(color.r, min(color.g, color.b));
  const uint8_t delta = uint8_t(maximum - minimum);
  LwExactHsv hsv{0, 0, maximum};
  if (delta == 0 || maximum == 0) return hsv;
  hsv.saturation = uint8_t((uint16_t(delta) * 255u + (maximum / 2)) / maximum);
  // Sixths of the wheel are 0..255 wide in FastLED units; 1530 = 6 * 255.
  int32_t scaled;
  if (maximum == color.r) scaled = (int32_t(color.g) - int32_t(color.b)) * 255 / delta;
  else if (maximum == color.g) scaled = (int32_t(color.b) - int32_t(color.r)) * 255 / delta + 510;
  else scaled = (int32_t(color.r) - int32_t(color.g)) * 255 / delta + 1020;
  if (scaled < 0) scaled += 1530;
  hsv.hue = uint8_t((uint32_t(scaled) * 256u) / 1530u);
  return hsv;
}

// hue16 is Q8 (high byte = FastLED hue), so a fractional hue lands between
// its neighbours; a whole hue gives exactly the 8-bit result.
static CRGB exactHsvToRgb16(uint16_t hue16, const LwExactHsv& hsv) {
  if (hsv.saturation == 0) return CRGB(hsv.value, hsv.value, hsv.value);
  const uint16_t sector = uint16_t((uint32_t(hue16) * 1530u) >> 16);
  const uint8_t index = uint8_t(sector / 255u);
  const uint8_t fraction = uint8_t(sector % 255u);
  const uint8_t p = uint8_t((uint16_t(hsv.value) * (255u - hsv.saturation)) / 255u);
  const uint8_t q = uint8_t((uint32_t(hsv.value) *
      (255u * 255u - uint32_t(hsv.saturation) * fraction)) / (255u * 255u));
  const uint8_t t = uint8_t((uint32_t(hsv.value) *
      (255u * 255u - uint32_t(hsv.saturation) * (255u - fraction))) / (255u * 255u));
  switch (index) {
    case 0: return CRGB(hsv.value, t, p);
    case 1: return CRGB(q, hsv.value, p);
    case 2: return CRGB(p, hsv.value, t);
    case 3: return CRGB(p, q, hsv.value);
    case 4: return CRGB(t, p, hsv.value);
    default: return CRGB(hsv.value, p, q);
  }
}

static CRGB exactHsvToRgb(const LwExactHsv& hsv) {
  return exactHsvToRgb16(uint16_t(hsv.hue) << 8, hsv);
}

void applyGlobalColorModifiers(CRGB* leds, uint16_t totalPixels, uint32_t now, const PatternModifiers& mods) {
  // Q8 hue shift: whole hues in the high byte, Drift's fraction in the low.
  int32_t hueShift16 = (int32_t(mods.customHue) - int32_t(LW_DEFAULT_CUSTOM_HUE)) * 256;
  if (mods.customDrift) {
    hueShift16 += int32_t(resolveDriftHue16(patternClock(now, mods), mods)) - int32_t(mods.customHue) * 256;
  }
  const bool shiftsHue = hueShift16 != 0;
  const bool changesSaturation = mods.customSaturation != LW_DEFAULT_CUSTOM_SATURATION;
  const uint8_t breatheScale = mods.customBreathe
    ? resolveBreatheScale(now, mods.breatheLowerPct, mods.breatheUpperPct, mods.breatheCycleSeconds)
    : 255;
  if (!shiftsHue && !changesSaturation && breatheScale >= 255) return;

  for (uint16_t i = 0; i < totalPixels; i++) {
    if (!(leds[i].r || leds[i].g || leds[i].b)) continue;
    if (shiftsHue || changesSaturation) {
      LwExactHsv hsv = rgbToExactHsv(leds[i]);
      const uint16_t hue16 = static_cast<uint16_t>((int32_t(hsv.hue) << 8) + hueShift16);
      if (changesSaturation) {
        uint16_t sat = (uint16_t(hsv.saturation) * mods.customSaturation + (LW_DEFAULT_CUSTOM_SATURATION / 2)) / LW_DEFAULT_CUSTOM_SATURATION;
        hsv.saturation = uint8_t(sat > 255 ? 255 : sat);
      }
      leds[i] = exactHsvToRgb16(hue16, hsv);
    }
    if (breatheScale < 255) leds[i].nscale8(breatheScale);
  }
}

static inline uint8_t hash8(uint16_t value, uint16_t salt = 0) {
  uint16_t x = value;
  x ^= salt * 109u;
  x ^= x >> 7;
  x *= 251u;
  x ^= x >> 9;
  return uint8_t(x & 0xff);
}

static KaleidoscopeSample patternCoordinateSample(
    uint16_t pixel, const PatternCoordinateContext* context) {
  if (!context || !context->kaleidoscope || context->sourcePixelCount == 0 ||
      (context->sourceStep != 1 && context->sourceStep != -1)) {
    return KaleidoscopeSample{};
  }
  const uint16_t sourceLed = kaleidoscopeModulo(
      static_cast<int32_t>(context->sourceStart) +
          static_cast<int32_t>(pixel) * context->sourceStep,
      context->sourcePixelCount);
  return sampleKaleidoscope(context->kaleidoscope, sourceLed);
}

// A continuous zone renders each range as a slice of one run; these two place
// the slice inside it. Every pattern reads position only through them (plus
// the kaleidoscope sample, which continuous zones never carry), so the slices
// stitch together exactly as one render of the whole run would.
static inline uint16_t patternLogicalPixel(uint16_t pixel,
                                           const PatternCoordinateContext* context) {
  return context && context->logicalCount
      ? static_cast<uint16_t>(context->logicalStart + pixel) : pixel;
}

static inline uint16_t patternLogicalCount(uint16_t totalPixels,
                                           const PatternCoordinateContext* context) {
  return context && context->logicalCount ? context->logicalCount : totalPixels;
}

static uint16_t patternSpatialIndex(uint16_t pixel,
                                    const PatternCoordinateContext* context) {
  if (!context || !context->kaleidoscope || context->sourcePixelCount == 0) {
    return patternLogicalPixel(pixel, context);
  }
  const KaleidoscopeSample sample = patternCoordinateSample(pixel, context);
  const uint16_t maximum = context->sourcePixelCount > 1
      ? static_cast<uint16_t>(context->sourcePixelCount - 1U) : 0;
  return static_cast<uint16_t>(sample.kaleidoscopeProgress * maximum + 0.5f);
}

static float patternUnitCoordinate(uint16_t pixel, uint16_t totalPixels,
                                   const PatternCoordinateContext* context) {
  if (context && context->kaleidoscope && context->sourcePixelCount > 0) {
    return patternCoordinateSample(pixel, context).kaleidoscopeProgress;
  }
  const uint16_t runPixels = patternLogicalCount(totalPixels, context);
  const uint16_t denominator = runPixels > 1 ? runPixels - 1U : 1U;
  return static_cast<float>(patternLogicalPixel(pixel, context)) / denominator;
}

static float recipeFract(float value) {
  return value - floorf(value);
}

static CRGB recipeColor(const lightweaver::RecipeColor& color) {
  return CRGB(color.red, color.green, color.blue);
}

static CRGB sampleRecipePalette(const lightweaver::NativeRecipe& recipe, float position) {
  if (recipe.paletteCount == 0) return CRGB::Black;
  if (recipe.paletteCount == 1) return recipeColor(recipe.palette[0]);
  float normalized = recipeFract(position);
  float scaled = normalized * float(recipe.paletteCount - 1);
  uint8_t lower = static_cast<uint8_t>(scaled);
  uint8_t upper = min<uint8_t>(recipe.paletteCount - 1, lower + 1);
  uint8_t amount = static_cast<uint8_t>((scaled - float(lower)) * 255.0f);
  return blend(recipeColor(recipe.palette[lower]), recipeColor(recipe.palette[upper]), amount);
}

static float transformedRecipeCoordinate(
    float coordinate, const lightweaver::NativeRecipeLayer& layer) {
  float value = coordinate;
  for (uint8_t index = 0; index < layer.transformCount; index++) {
    const lightweaver::RecipeTransform& transform = layer.transforms[index];
    if (transform.node == lightweaver::RecipeTransformNode::Scale) {
      value *= transform.amount;
    } else if (transform.node == lightweaver::RecipeTransformNode::Offset) {
      value += transform.amount;
    } else if (transform.node == lightweaver::RecipeTransformNode::Repeat) {
      value = recipeFract(value * transform.amount);
    } else if (transform.node == lightweaver::RecipeTransformNode::Mirror) {
      float folded = recipeFract(value * 0.5f) * 2.0f;
      value = folded <= 1.0f ? folded : 2.0f - folded;
    }
  }
  return recipeFract(value);
}

static float recipeModulation(const lightweaver::NativeRecipeLayer& layer,
                              uint32_t now) {
  float result = 0.0f;
  for (uint8_t index = 0; index < layer.modulatorCount; index++) {
    const lightweaver::RecipeModulator& modulator = layer.modulators[index];
    uint32_t rateQ16 = static_cast<uint32_t>(modulator.rate * 65536.0f);
    // Q8 phase (high byte = the old 8-bit phase): keeping the fraction lets a
    // slow LFO glide instead of stepping 1/256 of its cycle at a time.
    const uint16_t phase16 = static_cast<uint16_t>(
        (static_cast<uint64_t>(now) * rateQ16) / 1000U +
        (modulator.seed & 0xffffU));
    float sampled = 0.0f;
    if (modulator.node == lightweaver::RecipeModulatorNode::Lfo) {
      sampled = float(sinFine8(phase16)) / 255.0f;
    } else {
      sampled = float(inoise8(phase16,
                              uint16_t(modulator.seed & 0xffffU))) / 255.0f;
    }
    result += modulator.offset + ((sampled * 2.0f - 1.0f) * modulator.depth);
  }
  return result;
}

static float recipeMaskAlpha(float coordinate,
                             const lightweaver::NativeRecipeLayer& layer) {
  if (layer.mask == lightweaver::RecipeMaskNode::None) return 1.0f;
  if (layer.mask == lightweaver::RecipeMaskNode::Radial) {
    float distance = fabsf(coordinate - layer.maskCenter);
    if (distance <= layer.maskRadius - layer.maskSoftness) return 1.0f;
    if (distance >= layer.maskRadius) return 0.0f;
    if (layer.maskSoftness <= 0.0f) return 0.0f;
    return (layer.maskRadius - distance) / layer.maskSoftness;
  }
  if (coordinate < layer.maskStart || coordinate > layer.maskEnd) return 0.0f;
  if (layer.maskSoftness <= 0.0f) return 1.0f;
  float leading = (coordinate - layer.maskStart) / layer.maskSoftness;
  float trailing = (layer.maskEnd - coordinate) / layer.maskSoftness;
  return min(1.0f, max(0.0f, min(leading, trailing)));
}

static void compositeRecipeLayer(CRGB& destination, CRGB source, float alpha,
                                 lightweaver::RecipeBlendMode blendMode,
                                 bool firstLayer) {
  uint8_t amount = static_cast<uint8_t>(constrain(int(alpha * 255.0f), 0, 255));
  CRGB blended = destination;
  if (blendMode == lightweaver::RecipeBlendMode::Add) {
    blended.r = qadd8(destination.r, source.r);
    blended.g = qadd8(destination.g, source.g);
    blended.b = qadd8(destination.b, source.b);
  } else if (blendMode == lightweaver::RecipeBlendMode::Max) {
    blended.r = max(destination.r, source.r);
    blended.g = max(destination.g, source.g);
    blended.b = max(destination.b, source.b);
  } else if (blendMode == lightweaver::RecipeBlendMode::Crossfade || firstLayer) {
    blended = source;
  } else {
    blended.r = scale8(destination.r, source.r);
    blended.g = scale8(destination.g, source.g);
    blended.b = scale8(destination.b, source.b);
  }
  destination = blend(destination, blended, amount);
}

// Shape patterns: each light's colour depends on where it sits in the piece
// (the position table, logical order, indexed by globalStart + pixel), not on
// its place along a strip. The pattern clock is the same per-zone clock every
// native recipe runs on, so Speed and tuning keep working. Sound levels only
// scale what the pattern draws; they never reach the clock.
//
// With no ready position table the zone plays a slow, dim palette drift along
// its own length instead: never black, never a surprise, and the Studio
// report (/api/status shapeMap "missing") says why.
static bool renderShapeRecipe(const lightweaver::NativeRecipe& recipe, CRGB* leds,
                              uint16_t totalPixels, uint32_t now,
                              const PatternModifiers& mods,
                              const PatternCoordinateContext* context) {
  if (recipe.paletteCount < lightweaver::LW_RECIPE_MIN_PALETTE_COLORS ||
      recipe.shape.shapeId >= lightweaver::kShapePatternCount) return false;
  const uint32_t clockMs = patternClock(now, mods);
  const uint16_t globalStart = context ? context->globalStart : 0;
  uint16_t mapCount = 0;
  const lightweaver::ShapePixel* map = lightweaver::shapeMapPixels(mapCount);
  if (map && static_cast<uint32_t>(globalStart) + totalPixels <= mapCount) {
    const uint32_t startedUs = micros();
    uint8_t rgb8[lightweaver::kShapePaletteMax * 3] = {};
    for (uint8_t index = 0; index < recipe.paletteCount; index++) {
      rgb8[index * 3] = recipe.palette[index].red;
      rgb8[index * 3 + 1] = recipe.palette[index].green;
      rgb8[index * 3 + 2] = recipe.palette[index].blue;
    }
    lightweaver::ShapePalette palette;
    lightweaver::shapePaletteFromRgb8(palette, rgb8, recipe.paletteCount);
    float params[lightweaver::kShapeParamCount];
    lightweaver::shapeResolveParams(recipe.shape.shapeId, recipe.shape.params,
                                    lightweaver::LW_SHAPE_RECIPE_PARAMS, params);
    lightweaver::ShapeFrame frame;
    lightweaver::shapePrepare(recipe.shape.shapeId, static_cast<double>(clockMs) / 1000.0, params,
                              lightweaver::kShapeParamCount, frame);
    const lightweaver::ShapeBands bands = lightweaver::soundLevels().current();
    for (uint16_t pixel = 0; pixel < totalPixels; pixel++) {
      const lightweaver::ShapePixel& position = map[globalStart + pixel];
      if (!lightweaver::shapePixelActive(position)) {
        leds[pixel] = CRGB::Black;
        continue;
      }
      const lightweaver::ShapeRgb rgb = lightweaver::shapeRender(
          recipe.shape.shapeId, position, frame, params, palette, bands);
      leds[pixel] = CRGB(rgb.r, rgb.g, rgb.b);
    }
    lightweaver::shapeRenderStatsRecord(micros() - startedUs);
  } else {
    // 1200 s is an exact number of 50 s drift periods, so the wrap is seamless.
    const float seconds = static_cast<float>(clockMs % 1200000U) / 1000.0f;
    const uint16_t denominator = totalPixels > 1 ? totalPixels - 1U : 1U;
    for (uint16_t pixel = 0; pixel < totalPixels; pixel++) {
      const float position = 0.5f * static_cast<float>(pixel) / denominator + seconds * 0.02f;
      const float fold = 1.0f - fabsf(2.0f * recipeFract(position) - 1.0f);
      CRGB color = sampleRecipePalette(recipe, fold);
      color.nscale8(110);
      leds[pixel] = color;
    }
  }
  if (mods.hueShift != 0) {
    for (uint16_t pixel = 0; pixel < totalPixels; pixel++) {
      if (!(leds[pixel].r || leds[pixel].g || leds[pixel].b)) continue;
      LwExactHsv hsv = rgbToExactHsv(leds[pixel]);
      hsv.hue = shiftHue(hsv.hue, mods.hueShift);
      leds[pixel] = exactHsvToRgb(hsv);
    }
  }
  applyGlobalColorModifiers(leds, totalPixels, now, mods);
  return true;
}

bool renderNativeRecipe(const lightweaver::NativeRecipe& recipe, CRGB* leds,
                        uint16_t totalPixels, uint32_t now,
                        const PatternModifiers& mods,
                        const PatternCoordinateContext* context) {
  if (!leds || totalPixels == 0 || recipe.version != lightweaver::LW_RECIPE_SCHEMA_VERSION) {
    return false;
  }
  if (recipe.kind == lightweaver::NativeRecipeKind::ColorJourney) {
    const uint16_t globalStart = context ? context->globalStart : 0;
    if (globalStart + totalPixels > recipe.colorJourney.phaseCount) return false;
    const uint64_t elapsedMs = lightweaver::advanceColorJourneyElapsedMs(recipe, now);
    uint32_t cachedSegmentStart = 0, cachedSegmentEnd = 0;
    bool cachedReversed = false;
    uint32_t cachedSpanStart = 0, cachedSpanEnd = 0;
    uint8_t cachedSpan = 0;
    for (uint16_t pixel = 0; pixel < totalPixels; pixel++) {
      uint16_t phasePixel = globalStart + pixel;
      const bool affine = recipe.colorJourney.version == lightweaver::LW_COLOR_JOURNEY_V2_VERSION ||
                          recipe.colorJourney.version == lightweaver::LW_COLOR_JOURNEY_V3_VERSION;
      if (affine && context && context->outputs) {
        // Cache a wiring segment until its logical boundary is crossed. Affine
        // stays in physical order; reversal never splits authored spans.
        if (phasePixel < cachedSegmentStart || phasePixel >= cachedSegmentEnd) {
          bool found = false;
          for (uint8_t outputIndex = 0; outputIndex < context->outputCount && !found; ++outputIndex) {
            const OutputConfig& output = context->outputs[outputIndex];
            uint32_t segmentStart = output.start;
            for (uint8_t segmentIndex = 0; segmentIndex < output.segmentCount; ++segmentIndex) {
              const OutputSegmentConfig& segment = output.segments[segmentIndex];
              if (phasePixel >= segmentStart && phasePixel < segmentStart + segment.count) {
                cachedSegmentStart = segmentStart;
                cachedSegmentEnd = segmentStart + segment.count;
                cachedReversed = segment.reversed;
                found = true;
                break;
              }
              segmentStart += segment.count;
            }
          }
          if (!found) return false;
        }
        if (cachedReversed) phasePixel = cachedSegmentEnd - 1U - (phasePixel - cachedSegmentStart);
      }
      uint16_t phase;
      if (affine) {
        if (phasePixel < cachedSpanStart || phasePixel >= cachedSpanEnd) {
          cachedSpanStart = 0;
          for (cachedSpan = 0; cachedSpan < recipe.colorJourney.phaseSpanCount; ++cachedSpan) {
            cachedSpanEnd = cachedSpanStart + recipe.colorJourneyPhaseSpans[cachedSpan].count;
            if (phasePixel < cachedSpanEnd) break;
            cachedSpanStart = cachedSpanEnd;
          }
          if (cachedSpan == recipe.colorJourney.phaseSpanCount) return false;
        }
        phase = lightweaver::sampleColorJourneyPhaseSpan(
            recipe.colorJourneyPhaseSpans[cachedSpan], phasePixel - cachedSpanStart);
      } else {
        phase = recipe.colorJourneyPhases[phasePixel];
      }
      const lightweaver::RecipeColor sampled = lightweaver::sampleColorJourneyPixel(recipe, phase, elapsedMs);
      leds[pixel] = CRGB(sampled.red, sampled.green, sampled.blue);
    }
    return true;
  }
  if (recipe.kind == lightweaver::NativeRecipeKind::Shape) {
    return renderShapeRecipe(recipe, leds, totalPixels, now, mods, context);
  }
  if (recipe.paletteCount < lightweaver::LW_RECIPE_MIN_PALETTE_COLORS ||
      recipe.layerCount > lightweaver::LW_RECIPE_MAX_LAYERS) return false;
  const uint32_t recipeNow = patternClock(now, mods);
  for (uint16_t pixel = 0; pixel < totalPixels; pixel++) {
    const uint16_t spatialPixel = patternSpatialIndex(pixel, context);
    float coordinate = patternUnitCoordinate(pixel, totalPixels, context);
    CRGB composed = CRGB::Black;
    for (uint8_t layerIndex = 0; layerIndex < recipe.layerCount; layerIndex++) {
      const lightweaver::NativeRecipeLayer& layer = recipe.layers[layerIndex];
      float x = transformedRecipeCoordinate(coordinate, layer);
      float modulation = recipeModulation(layer, recipeNow);
      float timePhase = (float(recipeNow % 3600000U) / 1000.0f) * layer.speed;
      float samplePosition = x * layer.frequency + layer.phase + timePhase + modulation;
      float intensity = 1.0f;
      CRGB color;
      if (layer.source == lightweaver::RecipeSourceNode::Solid) {
        color = recipeColor(recipe.palette[layer.colorIndex % recipe.paletteCount]);
      } else if (layer.source == lightweaver::RecipeSourceNode::Palette) {
        color = sampleRecipePalette(recipe, samplePosition);
      } else if (layer.source == lightweaver::RecipeSourceNode::Wave) {
        uint8_t wave = sinFine8(static_cast<uint16_t>(recipeFract(samplePosition) * 65535.0f));
        intensity = float(wave) / 255.0f;
        color = sampleRecipePalette(recipe, intensity);
      } else if (layer.source == lightweaver::RecipeSourceNode::FastLedNoise) {
        uint16_t noiseX = static_cast<uint16_t>(recipeFract(x * layer.scale) * 65535.0f);
        uint16_t noiseT = static_cast<uint16_t>((recipeNow / 8U) + recipe.seed + layerIndex * 977U);
        uint8_t noise = inoise8(noiseX, noiseT);
        intensity = float(noise) / 255.0f;
        color = sampleRecipePalette(recipe, intensity);
      } else {
        uint16_t frame = static_cast<uint16_t>(recipeNow / 50U);
        uint8_t sparkle = hash8(spatialPixel ^ uint16_t(recipe.seed), frame + layerIndex * 61U);
        intensity = layer.density <= 0.0f ? 0.0f
            : layer.density >= 1.0f ? 1.0f
            : sparkle >= static_cast<uint8_t>((1.0f - layer.density) * 255.0f)
                ? 1.0f : 0.0f;
        color = intensity > 0.0f
            ? recipeColor(recipe.palette[recipe.paletteCount - 1])
            : recipeColor(recipe.palette[0]);
      }
      if (layer.thresholdEnabled && intensity < layer.threshold) intensity = 0.0f;
      float alpha = constrain(layer.opacity * layer.brightness * intensity *
                              recipeMaskAlpha(x, layer), 0.0f, 1.0f);
      compositeRecipeLayer(composed, color, alpha, layer.blend, layerIndex == 0);
    }
    leds[pixel] = composed;
    if (mods.hueShift != 0 && (leds[pixel].r || leds[pixel].g || leds[pixel].b)) {
      // Same exact pair as applyGlobalColorModifiers: the advanced Hue shift
      // is skipped at 0, so a lossy round trip would dump its whole recolor onto
      // the first notch instead of shifting by one notch's worth of hue.
      LwExactHsv hsv = rgbToExactHsv(leds[pixel]);
      hsv.hue = shiftHue(hsv.hue, mods.hueShift);
      leds[pixel] = exactHsvToRgb(hsv);
    }
  }
  applyGlobalColorModifiers(leds, totalPixels, now, mods);
  return true;
}

static bool isSupportedLegacyProceduralPattern(const String& patternId) {
  return patternId == "aurora" ||
         patternId == "custom-color" ||
         patternId == "ember" ||
         patternId == "plasma" ||
         patternId == "fire" ||
         patternId == "ocean" ||
         patternId == "ripple" ||
         patternId == "lava" ||
         patternId == "rainbow" ||
         patternId == "sparkle" ||
         patternId == "breathe" ||
         patternId == "warm-fade" ||
         patternId == "meteor" ||
         patternId == "chase" ||
         patternId == "scanner" ||
         patternId == "candle" ||
         patternId == "lightning" ||
         patternId == "neon" ||
         patternId == "matrix" ||
         patternId == "heartbeat" ||
         patternId == "stained" ||
         patternId == "confetti" ||
         patternId == "warp" ||
         patternId == "pulse-ring" ||
         patternId == "blocks" ||
         patternId == "bloom" ||
         patternId == "calm" ||
         patternId == "drift" ||
         patternId == "sunset" ||
         patternId == "twinkle" ||
         patternId == "wave";
}

bool isSupportedProceduralPattern(const String& patternId) {
  return isSupportedLegacyProceduralPattern(patternId) ||
         (!isSupportedPresetPattern(patternId) &&
          lightweaver::findNativeRecipe(patternId.c_str()) != nullptr);
}

bool isSupportedPresetPattern(const String& patternId) {
  return patternId == "warm-white" ||
         patternId == "cool-white" ||
         patternId == "photo-white" ||
         patternId == "blackout" ||
         patternId == "off" ||
         patternId == "test-red" ||
         patternId == "red" ||
         patternId == "test-green" ||
         patternId == "green" ||
         patternId == "test-blue" ||
         patternId == "blue" ||
         patternId == "test-white" ||
         patternId == "white";
}

bool isSupportedCompiledPattern(const String& patternId) {
  return isSupportedProceduralPattern(patternId) || isSupportedPresetPattern(patternId);
}

bool renderProceduralPattern(const String& preset, CRGB* leds, uint16_t totalPixels,
                             uint32_t now, const PatternModifiers& mods,
                             const PatternCoordinateContext* context) {
  if (!isSupportedProceduralPattern(preset)) return false;
  if (!isSupportedLegacyProceduralPattern(preset)) {
    const lightweaver::NativeRecipe* recipe = lightweaver::findNativeRecipe(preset.c_str());
    return recipe ? renderNativeRecipe(*recipe, leds, totalPixels, now, mods, context) : false;
  }
  uint32_t t = patternClock(now, mods);
  // Pattern motion follows the speed-scaled clock. These levels are uniform
  // across the frame, so calculate each active envelope once rather than once
  // per LED. The optional custom-Breathe post-pass intentionally remains on
  // raw wall-clock time in applyGlobalColorModifiers().
  const uint8_t breatheLevel = preset == "breathe"
    ? resolveBreatheScale(t, 85, 100, 9)
    : 255;
  const uint8_t calmLevel = preset == "calm"
    ? resolveBreatheScale(t, 15, 59, 12)
    : 255;
  if (preset == "warm-fade") {
    const WarmFadeColor sampled = sampleWarmFade(t);
    CRGB color(sampled.r, sampled.g, sampled.b);
    if (mods.hueShift != 0) {
      LwExactHsv hsv = rgbToExactHsv(color);
      hsv.hue = shiftHue(hsv.hue, mods.hueShift);
      color = exactHsvToRgb(hsv);
    }
    fill_solid(leds, totalPixels, color);
  } else if (preset == "custom-color") {
    // Start from the canonical neutral color so the shared post-pass owns hue,
    // saturation, speed-scaled Drift, and wall-clock custom Breathe exactly as
    // it does for every other compiled pattern.
    fill_solid(leds, totalPixels, CHSV(LW_DEFAULT_CUSTOM_HUE, LW_DEFAULT_CUSTOM_SATURATION, 220));
  } else {
    for (uint16_t i = 0; i < totalPixels; i++) {
    const uint16_t spatial = patternSpatialIndex(i, context);
    uint16_t count = context && context->kaleidoscope
        ? max<uint16_t>(1, context->sourcePixelCount)
        : max<uint16_t>(1, patternLogicalCount(totalPixels, context));
    uint8_t pos = uint8_t((uint32_t(spatial) * 255u) / count);
    if (preset == "ember") {
      uint8_t flicker = inoise8(spatial * 18, t / 7);
      CHSV color(shiftHue(8, mods.hueShift), 220, 120 + (flicker / 2));
      leds[i] = color;
    } else if (preset == "plasma") {
      uint8_t a = sinFine8(uint16_t((uint16_t(spatial) * 9u << 8) + timePhase16(t, 12)));
      uint8_t b = sinFine8(uint16_t((uint16_t(spatial) * 5u << 8) - timePhase16(t, 17)));
      uint8_t hue = shiftHue(uint8_t((uint16_t(a) + b) / 2), mods.hueShift);
      leds[i] = CHSV(hue, 210, 165 + (sin8(a + b) / 4));
    } else if (preset == "fire") {
      uint8_t heat = qadd8(inoise8(spatial * 24, t / 5), sinFine8(uint16_t((uint16_t(pos) << 8) + timePhase16(t, 10))) / 5);
      uint8_t hue = shiftHue(uint8_t(2 + heat / 9), mods.hueShift);
      leds[i] = CHSV(hue, 245, uint8_t(70 + (uint16_t(heat) * 2) / 3));
    } else if (preset == "ocean") {
      uint8_t w1 = sinFine8(uint16_t((uint16_t(spatial) * 6u << 8) + timePhase16(t, 18)));
      uint8_t w2 = sinFine8(uint16_t((uint16_t(spatial) * 3u << 8) - timePhase16(t, 25)));
      uint8_t wave = uint8_t((uint16_t(w1) + w2) / 2);
      leds[i] = CHSV(shiftHue(135 + wave / 8, mods.hueShift), 190, 70 + wave / 2);
    } else if (preset == "ripple") {
      int mid = int(count) / 2;
      uint8_t dist = uint8_t(min(255, abs(int(spatial) - mid) * 510 / max<int>(1, count)));
      uint8_t ring = sinFine8(uint16_t((uint16_t(dist) * 4u << 8) - timePhase16(t, 8)));
      uint8_t level = ring > 150 ? uint8_t((ring - 150) * 2) : uint8_t(ring / 8);
      leds[i] = CHSV(shiftHue(145, mods.hueShift), 190, level);
    } else if (preset == "lava") {
      uint8_t blob = inoise8(spatial * 11 + sinFine8(timePhase16(t, 24)), t / 18);
      uint8_t hue = shiftHue(250 + blob / 14, mods.hueShift);
      leds[i] = CHSV(hue, 235, 58 + blob / 2);
    } else if (preset == "rainbow") {
      leds[i] = hsvFine(shiftHue16(uint16_t((uint16_t(spatial) * 4u << 8) + timePhase16(t, 22)), mods.hueShift), 190, 220);
    } else if (preset == "sparkle") {
      uint16_t frame = uint16_t(t / 70);
      uint8_t spark = hash8(spatial * 19u, frame);
      if (spark > 242) leds[i] = CRGB::White;
      else leds[i] = CHSV(shiftHue(160, mods.hueShift), 150, 18 + inoise8(spatial * 12, t / 30) / 10);
    } else if (preset == "breathe") {
      leds[i] = CHSV(shiftHue(32, mods.hueShift), 90, breatheLevel);
    } else if (preset == "meteor") {
      // The head moves a fraction of an LED per frame: blend the frame at
      // this whole step with the next one instead of jumping a pixel.
      auto meteorAt = [&](uint32_t step) -> CRGB {
        uint16_t head = step % count;
        uint16_t forward = (spatial + count - head) % count;
        uint8_t tail = forward > 18 ? 0 : uint8_t(230 - forward * 12);
        return CHSV(shiftHue(165, mods.hueShift), tail > 190 ? 40 : 150, tail);
      };
      leds[i] = mixRgbQ8(meteorAt(t / 18), meteorAt(t / 18 + 1), stepFraction(t, 18));
    } else if (preset == "chase") {
      const uint16_t hue16 = shiftHue16(timePhase16(t, 28), mods.hueShift);
      auto chaseAt = [&](uint32_t step) -> CRGB {
        uint16_t head = step % count;
        uint16_t distance = min<uint16_t>((spatial + count - head) % count, (head + count - spatial) % count);
        uint8_t level = distance > 6 ? 8 : uint8_t(230 - distance * 30);
        return hsvFine(hue16, 230, level);
      };
      leds[i] = mixRgbQ8(chaseAt(t / 16), chaseAt(t / 16 + 1), stepFraction(t, 16));
    } else if (preset == "scanner") {
      auto scannerAt = [&](uint32_t step) -> CRGB {
        uint16_t head = step % count;
        uint16_t distance = abs(int(spatial) - int(head));
        uint8_t level = distance > 8 ? 0 : 220 - (distance * 24);
        return CHSV(shiftHue(16, mods.hueShift), 200, level);
      };
      // Not across the wrap: the head jumps from the far end back to 0 there.
      const uint32_t step = t / 28;
      leds[i] = (step + 1) % count == 0
          ? scannerAt(step)
          : mixRgbQ8(scannerAt(step), scannerAt(step + 1), stepFraction(t, 28));
    } else if (preset == "candle") {
      uint8_t flicker = qadd8(inoise8(spatial * 17, t / 4) / 2, inoise8(spatial * 31 + 80, t / 7) / 3);
      leds[i] = CHSV(shiftHue(22 + flicker / 24, mods.hueShift), 210, 70 + flicker / 2);
    } else if (preset == "lightning") {
      uint16_t frame = uint16_t(t / 110);
      bool strike = hash8(frame, 77) > 218;
      uint8_t bolt = hash8(spatial * 23u, frame);
      if (strike && bolt > 116) leds[i] = CHSV(shiftHue(164, mods.hueShift), bolt > 224 ? 20 : 80, bolt);
      else leds[i] = CRGB::Black;
    } else if (preset == "neon") {
      uint8_t seg = uint8_t((uint32_t(spatial) * 7u) / count);
      uint8_t flicker = hash8(seg * 31u, uint16_t(t / 90));
      uint8_t level = flicker > 18 ? 220 : 30;
      leds[i] = hsvFine(shiftHue16(uint16_t((uint16_t(seg) * 36u << 8) + timePhase16(t, 80)), mods.hueShift), 240, level);
    } else if (preset == "matrix") {
      auto matrixAt = [&](uint32_t step) -> CRGB {
        uint8_t stream = uint8_t((spatial * 13 + step) % 48);
        uint8_t level = stream < 8 ? uint8_t(230 - stream * 24) : 8;
        return CHSV(shiftHue(96, mods.hueShift), stream < 2 ? 40 : 240, level);
      };
      leds[i] = mixRgbQ8(matrixAt(t / 9), matrixAt(t / 9 + 1), stepFraction(t, 9));
    } else if (preset == "heartbeat") {
      auto heartbeatAt = [&](uint32_t step) -> CRGB {
        uint8_t phase = uint8_t(step & 0xff);
        uint8_t p1 = phase < 26 ? uint8_t(230 - phase * 7) : 0;
        uint8_t p2 = phase > 42 && phase < 68 ? uint8_t(170 - (phase - 42) * 5) : 0;
        return CHSV(shiftHue(252, mods.hueShift), 240, max<uint8_t>(18, max<uint8_t>(p1, p2)));
      };
      leds[i] = mixRgbQ8(heartbeatAt(t / 5), heartbeatAt(t / 5 + 1), stepFraction(t, 5));
    } else if (preset == "stained") {
      uint8_t cell = inoise8(spatial * 42, 12);
      uint8_t vein = abs(int(cell) - 128) < 18 ? 24 : 180;
      leds[i] = hsvFine(shiftHue16(uint16_t((uint16_t(cell) << 8) + timePhase16(t, 90)), mods.hueShift), 220, vein);
    } else if (preset == "confetti") {
      uint16_t frame = uint16_t(t / 85);
      uint8_t seed = hash8(spatial * 29u, frame);
      if (seed > 232) leds[i] = CHSV(shiftHue(hash8(spatial * 9u, frame + 31), mods.hueShift), 230, 230);
      else leds[i] = CRGB::Black;
    } else if (preset == "warp") {
      int mid = int(count) / 2;
      uint8_t dist = uint8_t(min(255, abs(int(spatial) - mid) * 510 / max<int>(1, count)));
      uint8_t streak = sinFine8(uint16_t((uint16_t(dist) * 5u << 8) - timePhase16(t, 5)));
      uint8_t level = streak > 185 ? uint8_t((streak - 185) * 3) : uint8_t(streak / 12);
      // Saturation eases toward white in the bright core instead of switching
      // at one level, which flickered as the core crossed it.
      const uint8_t saturation = level <= 150 ? 120 : level >= 210 ? 30
          : uint8_t(120 - (uint16_t(level - 150) * 3) / 2);
      leds[i] = CHSV(shiftHue(166, mods.hueShift), saturation, level);
    } else if (preset == "pulse-ring") {
      int mid = int(count) / 2;
      uint8_t dist = uint8_t(min(255, abs(int(spatial) - mid) * 510 / max<int>(1, count)));
      uint8_t pulse = sinFine8(uint16_t((uint16_t(dist) * 3u << 8) - timePhase16(t, 7)));
      uint8_t level = pulse > 145 ? uint8_t((pulse - 145) * 2) : 8;
      leds[i] = CHSV(shiftHue(218, mods.hueShift), 220, level);
    } else if (preset == "blocks") {
      uint8_t block = uint8_t((spatial / 6 + t / 360) % 6);
      leds[i] = CHSV(shiftHue(block * 42, mods.hueShift), 220, 180);
    } else if (preset == "bloom") {
      int mid = int(count) / 2;
      uint8_t dist = uint8_t(min(255, abs(int(spatial) - mid) * 510 / max<int>(1, count)));
      uint8_t bloom = qsub8(255, dist);
      uint8_t pulse = sinFine8(timePhase16(t, 16));
      // qadd8: a plain + wrapped past 255 at the bright centre, so the middle
      // LEDs blinked dark at the top of every pulse.
      leds[i] = CHSV(shiftHue(226 + bloom / 12, mods.hueShift), 155, qadd8(42, scale8(bloom, pulse)));
    } else if (preset == "calm") {
      uint8_t wave = sinFine8(uint16_t((uint16_t(spatial) * 5u << 8) + timePhase16(t, 32)));
      leds[i] = CHSV(shiftHue(132 + wave / 10, mods.hueShift), 110, calmLevel);
    } else if (preset == "drift") {
      uint16_t hue16 = shiftHue16(uint16_t((uint16_t(pos) << 8) + timePhase16(t, 80)), mods.hueShift);
      uint8_t level = 105 + sinFine8(uint16_t((uint16_t(spatial) * 4u << 8) + timePhase16(t, 30))) / 3;
      leds[i] = hsvFine(hue16, 105, level);
    } else if (preset == "sunset") {
      // Slow gradient that drifts through warm hues: deep magenta to
      // orange to gold. Position-dependent base, time-dependent drift.
      auto sunsetAt = [&](uint32_t step) -> CRGB {
        uint8_t drift = uint8_t(step);
        uint8_t pos = uint8_t((spatial * 256 / count) + drift);
        // Map 0..255 onto 220..32 (magenta through red/orange to gold)
        uint8_t hue = 220 - uint8_t((uint16_t(pos) * 188) / 255);
        uint8_t sat = 210 + (sin8(pos * 2) / 16);
        uint8_t val = 140 + (sin8(pos) / 4);
        return CHSV(shiftHue(hue, mods.hueShift), sat, val);
      };
      leds[i] = mixRgbQ8(sunsetAt(t / 60), sunsetAt(t / 60 + 1), stepFraction(t, 60));
    } else if (preset == "twinkle") {
      // Dim warm base with random sparkles. Each pixel has a pseudo-random
      // time offset that periodically peaks. Reads like a fireplace.
      uint8_t baseHue = shiftHue(24, mods.hueShift);
      uint8_t base = 36 + (inoise8(spatial * 30, t / 12) / 8);
      uint8_t sparkle = sinFine8(uint16_t(timePhase16(t, 6) + (uint16_t(spatial) * 47u << 8)));
      uint8_t boost = sparkle > 200 ? uint8_t((sparkle - 200) * 3) : 0;
      leds[i] = CHSV(baseHue, 220, qadd8(base, boost));
    } else if (preset == "wave") {
      // Structured sinusoidal motion: clean palette ride, no chaos.
      uint8_t wave = sinFine8(uint16_t((uint16_t(spatial) * 8u << 8) + timePhase16(t, 14)));
      uint8_t hue = shiftHue(140 + (wave / 4), mods.hueShift);
      leds[i] = CHSV(hue, 180, 90 + (wave / 2));
    } else {
      // Default / aurora — teal wave.
      uint8_t wave = sinFine8(uint16_t((uint16_t(spatial) * 6u << 8) + timePhase16(t, 18)));
      uint8_t hue = shiftHue(118 + (wave / 5), mods.hueShift);
      leds[i] = CHSV(hue, 135 + (wave / 5), 120 + (wave / 3));
    }
    }
  }
  applyGlobalColorModifiers(leds, totalPixels, now, mods);
  return true;
}

bool renderPresetPattern(const String& preset, CRGB* leds, uint16_t totalPixels, const PatternModifiers& mods) {
  return renderPresetPattern(preset, leds, totalPixels, millis(), mods);
}

bool renderPresetPattern(const String& preset, CRGB* leds, uint16_t totalPixels, uint32_t now, const PatternModifiers& mods) {
  if (!isSupportedPresetPattern(preset)) return false;
  if (preset == "blackout" || preset == "off") {
    fill_solid(leds, totalPixels, CRGB::Black);
    return true;
  }
  if (preset == "test-red" || preset == "red") {
    fill_solid(leds, totalPixels, CRGB::Red);
    return true;
  }
  if (preset == "test-green" || preset == "green") {
    fill_solid(leds, totalPixels, CRGB::Green);
    return true;
  }
  if (preset == "test-blue" || preset == "blue") {
    fill_solid(leds, totalPixels, CRGB::Blue);
    return true;
  }
  if (preset == "test-white" || preset == "white") {
    fill_solid(leds, totalPixels, CRGB::White);
    return true;
  }
  // Hue-shifted whites: warm-white at hue 32, cool-white at hue 160, photo-white at hue 28
  uint8_t baseHue = 32;
  uint8_t saturation = 80;
  uint8_t value = 220;
  if (preset == "cool-white") { baseHue = 160; saturation = 90; }
  else if (preset == "photo-white") { baseHue = 28; saturation = 60; }
  CHSV color(shiftHue(baseHue, mods.hueShift), saturation, value);
  fill_solid(leds, totalPixels, color);
  applyGlobalColorModifiers(leds, totalPixels, now, mods);
  return true;
}
