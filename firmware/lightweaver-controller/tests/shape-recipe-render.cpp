// Runs the shipped renderNativeRecipe() shape path (LightweaverPatterns.cpp)
// on a host with the FastLED/Arduino stubs: a shape look reads the position
// table by globalStart + pixel, draws exactly what shapeRender() draws, paints
// inactive lights black, plays a calm never-black drift without a table, takes
// its time from the per-zone pattern clock, and lets sound change brightness
// but never speed.

#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

#include "LightweaverPatterns.h"
#include "LightweaverShapeMap.h"
#include "LightweaverSoundLevels.h"

// The two symbols Patterns.cpp expects its host to provide (main.cpp and
// LightweaverRecipe.cpp on the card). This test renders a recipe it holds
// directly, so neither is ever reached.
KaleidoscopeSample sampleKaleidoscope(const KaleidoscopeMappingConfig*, uint16_t) { return KaleidoscopeSample{}; }
namespace lightweaver {
const NativeRecipe* findNativeRecipe(const char*) { return nullptr; }
}  // namespace lightweaver

using namespace lightweaver;

namespace {

NativeRecipe shapeRecipe(uint8_t shapeId) {
  NativeRecipe recipe;
  recipe.kind = NativeRecipeKind::Shape;
  recipe.shape.shapeId = shapeId;
  for (uint8_t i = 0; i < LW_SHAPE_RECIPE_PARAMS; i++) recipe.shape.params[i] = shapePatternParamDefault(shapeId, i);
  recipe.palette[0] = RecipeColor{255, 59, 107};
  recipe.palette[1] = RecipeColor{255, 179, 71};
  recipe.palette[2] = RecipeColor{76, 201, 240};
  recipe.paletteCount = 3;
  return recipe;
}

void loadTable(uint16_t count) {
  ShapePixel* px = static_cast<ShapePixel*>(std::malloc(sizeof(ShapePixel) * count));
  for (uint16_t i = 0; i < count; i++) {
    px[i] = shapePixelFromXY(float(i % 8) / 7.0f, float(i / 8) / float((count + 7) / 8));
  }
  px[5] = ShapePixel{-1.0f, -1.0f, 0.0f, 0.0f};  // one light that is not in the artwork
  shapeMapSwap(px, count, "abc", 1);
}

PatternModifiers clockAt(uint32_t ms) {
  PatternModifiers mods;
  mods.patternClockMs = ms;
  mods.hasPatternClock = true;
  return mods;
}

int brightness(const CRGB& c) { return c.r + c.g + c.b; }

void recipeUnionDidNotGrow() {
  if (sizeof(void*) == 8) assert(sizeof(NativeRecipe) == 760);  // same as before ShapeRecipe joined the union
  assert(sizeof(ShapeRecipe) <= sizeof(uint16_t) * LW_COLOR_JOURNEY_MAX_PIXELS);
}

void drawsWhatShapeRenderDraws() {
  loadTable(32);
  const NativeRecipe recipe = shapeRecipe(kShapePetalBloom);
  std::vector<CRGB> leds(16);
  PatternCoordinateContext context;
  context.globalStart = 8;  // this zone starts at logical pixel 8
  assert(renderNativeRecipe(recipe, leds.data(), 16, 0, clockAt(7300), &context));

  uint8_t rgb8[9] = {255, 59, 107, 255, 179, 71, 76, 201, 240};
  ShapePalette palette;
  shapePaletteFromRgb8(palette, rgb8, 3);
  float params[kShapeParamCount];
  shapeResolveParams(kShapePetalBloom, recipe.shape.params, 2, params);
  ShapeFrame frame;
  shapePrepare(kShapePetalBloom, 7.3, params, kShapeParamCount, frame);
  uint16_t count = 0;
  const ShapePixel* map = shapeMapPixels(count);
  assert(map && count == 32);
  int lit = 0;
  for (uint16_t i = 0; i < 16; i++) {
    const ShapeRgb expected = shapeRender(kShapePetalBloom, map[8 + i], frame, params, palette, ShapeBands{0, 0, 0});
    assert(leds[i].r == expected.r && leds[i].g == expected.g && leds[i].b == expected.b);
    if (brightness(leds[i])) lit++;
  }
  assert(lit > 4);  // a real picture, not a blank frame
  // A zone that would run past the table does not render from it.
  context.globalStart = 24;
  std::vector<CRGB> past(16);
  assert(renderNativeRecipe(recipe, past.data(), 16, 0, clockAt(0), &context));
  for (const CRGB& c : past) assert(brightness(c) > 0);  // calm drift, never black
}

void inactiveLightsAreBlack() {
  loadTable(32);
  std::vector<CRGB> leds(32);
  assert(renderNativeRecipe(shapeRecipe(kShapeRingTide), leds.data(), 32, 0, clockAt(1000), nullptr));
  assert(brightness(leds[5]) == 0);
}

void noTablePlaysACalmDrift() {
  shapeMapSwap(nullptr, 0, nullptr, 0);
  assert(shapeMapStatusFor("abc") == ShapeMapStatus::Missing);
  std::vector<CRGB> leds(40);
  for (uint32_t ms : {0u, 5000u, 61000u, 1199999u, 3600000u}) {
    assert(renderNativeRecipe(shapeRecipe(kShapeFireflies), leds.data(), 40, 0, clockAt(ms), nullptr));
    for (const CRGB& c : leds) assert(brightness(c) > 10);   // never black
    for (const CRGB& c : leds) assert(c.r < 200 && c.g < 200);  // and dim-ish
  }
  // It moves, slowly.
  std::vector<CRGB> later(40);
  renderNativeRecipe(shapeRecipe(kShapeFireflies), leds.data(), 40, 0, clockAt(0), nullptr);
  renderNativeRecipe(shapeRecipe(kShapeFireflies), later.data(), 40, 0, clockAt(10000), nullptr);
  int differing = 0;
  for (int i = 0; i < 40; i++) differing += !(leds[i] == later[i]);
  assert(differing > 0);
  // The drift wraps seamlessly at its 1200 s period.
  std::vector<CRGB> wrapped(40);
  renderNativeRecipe(shapeRecipe(kShapeFireflies), wrapped.data(), 40, 0, clockAt(1200000), nullptr);
  for (int i = 0; i < 40; i++) assert(std::abs(int(wrapped[i].r) - int(leds[i].r)) <= 1);
}

void timeComesFromThePatternClock() {
  loadTable(32);
  const NativeRecipe recipe = shapeRecipe(kShapeSpiralGalaxy);
  std::vector<CRGB> a(32), b(32), c(32);
  // Wall-clock `now` is ignored when the zone supplies its clock.
  renderNativeRecipe(recipe, a.data(), 32, 111, clockAt(20000), nullptr);
  renderNativeRecipe(recipe, b.data(), 32, 999999, clockAt(20000), nullptr);
  renderNativeRecipe(recipe, c.data(), 32, 111, clockAt(26000), nullptr);
  int movedWithClock = 0;
  for (int i = 0; i < 32; i++) {
    assert(a[i] == b[i]);
    movedWithClock += !(a[i] == c[i]);
  }
  assert(movedWithClock > 0);
}

void soundScalesPictureButNeverTheClock() {
  loadTable(32);
  const NativeRecipe recipe = shapeRecipe(kShapePetalBloom);
  std::vector<CRGB> quiet(32), loud(32);
  soundLevels() = SoundLevels{};
  renderNativeRecipe(recipe, quiet.data(), 32, 0, clockAt(9000), nullptr);
  soundLevels().accept(255, 255, 255, 1000);
  soundLevels().tick(1000);
  soundLevels().tick(2000);  // a packet is stale after 300 ms, so tick inside the hold
  soundLevels().accept(255, 255, 255, 2050);
  soundLevels().tick(2100);
  soundLevels().tick(2200);
  soundLevels().tick(2300);
  assert(soundLevels().current().bass > 0.5f);
  renderNativeRecipe(recipe, loud.data(), 32, 0, clockAt(9000), nullptr);
  int changed = 0;
  for (int i = 0; i < 32; i++) changed += !(quiet[i] == loud[i]);
  assert(changed > 0);  // the room is heard
  // ...and the frame the renderer prepares is identical for both: sound never
  // changes speed (checked at the maths level in shape-pattern-parity).
  soundLevels() = SoundLevels{};
}

void timingIsReported() {
  loadTable(2048);
  std::vector<CRGB> leds(2048);
  shapeMapState().renderMicrosSeen = false;
  shapeMapState().renderMicros = 0;
  for (int i = 0; i < 4; i++) {
    renderNativeRecipe(shapeRecipe(kShapeRisingEmbers), leds.data(), 2048, 0, clockAt(1000u * i), nullptr);
  }
  assert(shapeMapState().renderMicrosSeen);
}

void rejectsABadShapeId() {
  loadTable(32);
  NativeRecipe recipe = shapeRecipe(0);
  recipe.shape.shapeId = 200;
  std::vector<CRGB> leds(8);
  assert(!renderNativeRecipe(recipe, leds.data(), 8, 0, clockAt(0), nullptr));
  recipe = shapeRecipe(0);
  recipe.paletteCount = 1;
  assert(!renderNativeRecipe(recipe, leds.data(), 8, 0, clockAt(0), nullptr));
}

}  // namespace

int main() {
  recipeUnionDidNotGrow();
  drawsWhatShapeRenderDraws();
  inactiveLightsAreBlack();
  noTablePlaysACalmDrift();
  timeComesFromThePatternClock();
  soundScalesPictureButNeverTheClock();
  timingIsReported();
  rejectsABadShapeId();
  std::puts("shape recipe render host checks passed");
  return 0;
}
