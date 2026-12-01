// Symmetry sides: host tests over the exact functions the card calls.
//   - continuous zones: slices rendered with a logical offset stitch into the
//     same frame one render of the whole run produces (LightweaverPatterns.cpp)
//   - mirror copy index math, stretch, flip, multi-range order
//     (LightweaverZoneSymmetry.h)
//   - mirror validation rules (LightweaverZoneSymmetry.h)
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "LightweaverPatterns.h"
#include "LightweaverSequencePlayback.h"
#include "LightweaverZoneSymmetry.h"

KaleidoscopeSample sampleKaleidoscope(const KaleidoscopeMappingConfig*, uint16_t) {
  return KaleidoscopeSample{};
}

namespace lightweaver {
const NativeRecipe* findNativeRecipe(const char*) { return nullptr; }
}

constexpr uint8_t LW_MAX_RANGES_PER_ZONE_TEST = 6;
constexpr uint8_t LW_MAX_ZONES_TEST = 12;

struct TestRange {
  uint16_t start;
  uint16_t count;
};

struct TestZone {
  TestRange ranges[6];
  uint8_t rangeCount;
  uint8_t symmetryFlags = 0;
};

static int checks = 0;
#define CHECK(condition)                                                     \
  do {                                                                       \
    if (!(condition)) {                                                      \
      std::fprintf(stderr, "FAILED %s:%d  %s\n", __FILE__, __LINE__, #condition); \
      return false;                                                          \
    }                                                                        \
    checks++;                                                                \
  } while (0)

// A 30-pixel side made of two strips (12 + 18) must render exactly as one
// 30-pixel run: pixel 12 of the run lands on pixel 0 of the second strip.
static bool continuousIndexingSpansTwoRanges() {
  const char* patterns[] = {"aurora", "rainbow", "meteor", "chase", "sunset",
                            "ripple", "sparkle", "drift", "wave", "scanner"};
  const uint32_t now = 987654U;
  for (const char* pattern : patterns) {
    PatternModifiers mods;
    CRGB whole[30] = {};
    CRGB first[12] = {};
    CRGB second[18] = {};
    CRGB restarted[18] = {};
    CHECK(renderProceduralPattern(String(pattern), whole, 30, now, mods));

    PatternCoordinateContext firstSlice;
    firstSlice.logicalStart = 0;
    firstSlice.logicalCount = 30;
    PatternCoordinateContext secondSlice;
    secondSlice.logicalStart = 12;
    secondSlice.logicalCount = 30;
    CHECK(renderProceduralPattern(String(pattern), first, 12, now, mods, &firstSlice));
    CHECK(renderProceduralPattern(String(pattern), second, 18, now, mods, &secondSlice));
    for (uint16_t i = 0; i < 12; i++) CHECK(first[i] == whole[i]);
    for (uint16_t i = 0; i < 18; i++) CHECK(second[i] == whole[12 + i]);

    // Guard against a vacuous pass: the per-range default (each strip starts
    // its own run at 0) really does differ from the continuous run. Only for
    // gradient patterns: sparkle, chase, scanner and meteor can be uniformly
    // dark over a whole strip on any given frame.
    CHECK(renderProceduralPattern(String(pattern), restarted, 18, now, mods));
    const bool gradient = std::strcmp(pattern, "sparkle") != 0 && std::strcmp(pattern, "chase") != 0 &&
                          std::strcmp(pattern, "scanner") != 0 && std::strcmp(pattern, "meteor") != 0;
    if (gradient) {
      bool differs = false;
      for (uint16_t i = 0; i < 18; i++) differs = differs || restarted[i] != whole[12 + i];
      CHECK(differs);
    }
  }
  // No context, or a zero logicalCount, is today's behaviour exactly.
  PatternModifiers mods;
  CRGB plain[10] = {};
  CRGB zeroed[10] = {};
  PatternCoordinateContext unset;
  CHECK(renderProceduralPattern(String("rainbow"), plain, 10, 5000U, mods));
  CHECK(renderProceduralPattern(String("rainbow"), zeroed, 10, 5000U, mods, &unset));
  for (uint16_t i = 0; i < 10; i++) CHECK(plain[i] == zeroed[i]);
  return true;
}

static bool mirrorIndexMath() {
  // Equal lengths: identity, and flip is the exact reverse.
  for (uint32_t i = 0; i < 20; i++) {
    CHECK(lwMirrorSourceIndex(i, 20, 20, false) == i);
    CHECK(lwMirrorSourceIndex(i, 20, 20, true) == 19 - i);
  }
  // 24 -> 30: round(i * 23 / 29), ends pinned to the source's ends.
  const uint16_t expected[30] = {0, 1, 2, 2, 3, 4, 5, 6, 6, 7, 8, 9, 10, 10, 11,
                                 12, 13, 13, 14, 15, 16, 17, 17, 18, 19, 20, 21, 21, 22, 23};
  for (uint32_t i = 0; i < 30; i++) {
    CHECK(lwMirrorSourceIndex(i, 30, 24, false) == expected[i]);
    CHECK(lwMirrorSourceIndex(i, 30, 24, true) == expected[29 - i]);
  }
  // 30 -> 24 shrinks; one-pixel target reads source 0; empty source reads 0.
  CHECK(lwMirrorSourceIndex(0, 24, 30, false) == 0);
  CHECK(lwMirrorSourceIndex(23, 24, 30, false) == 29);
  CHECK(lwMirrorSourceIndex(0, 1, 30, false) == 0);
  CHECK(lwMirrorSourceIndex(3, 10, 0, false) == 0);
  // Large pieces do not overflow the intermediate product.
  CHECK(lwMirrorSourceIndex(65534, 65535, 65535, false) == 65534);
  return true;
}

static CRGB marker(uint16_t index) {
  return CRGB(static_cast<uint8_t>(index + 1), static_cast<uint8_t>(200 - index), 7);
}

static bool mirrorCopyEqualLengths() {
  // Source side: strips [0,10) then [20,30) -> logical 0..19.
  // Target side: strips [40,55) then [60,65) -> 20 pixels.
  CRGB leds[70] = {};
  const TestRange source[2] = {{0, 10}, {20, 10}};
  const TestRange target[2] = {{40, 15}, {60, 5}};
  for (uint16_t i = 0; i < 10; i++) leds[i] = marker(i);
  for (uint16_t i = 0; i < 10; i++) leds[20 + i] = marker(10 + i);
  const CRGB untouched(9, 9, 9);
  for (uint16_t i = 55; i < 60; i++) leds[i] = untouched;
  for (uint16_t i = 65; i < 70; i++) leds[i] = untouched;

  CHECK(lwCopyMirroredZone(leds, 70, source, 2, target, 2, false) == 20);
  for (uint16_t i = 0; i < 15; i++) CHECK(leds[40 + i] == marker(i));
  for (uint16_t i = 0; i < 5; i++) CHECK(leds[60 + i] == marker(15 + i));
  // Pixels between and after the target's strips are never written.
  for (uint16_t i = 55; i < 60; i++) CHECK(leds[i] == untouched);
  for (uint16_t i = 65; i < 70; i++) CHECK(leds[i] == untouched);
  // Source untouched.
  for (uint16_t i = 0; i < 10; i++) CHECK(leds[i] == marker(i));

  CHECK(lwCopyMirroredZone(leds, 70, source, 2, target, 2, true) == 20);
  for (uint16_t i = 0; i < 15; i++) CHECK(leds[40 + i] == marker(19 - i));
  for (uint16_t i = 0; i < 5; i++) CHECK(leds[60 + i] == marker(4 - i));
  return true;
}

static bool mirrorCopyStretches24To30() {
  CRGB leds[70] = {};
  const TestRange source[1] = {{0, 24}};
  const TestRange target[2] = {{30, 12}, {45, 18}};
  for (uint16_t i = 0; i < 24; i++) leds[i] = marker(i);
  CHECK(lwCopyMirroredZone(leds, 70, source, 1, target, 2, false) == 30);
  CHECK(leds[30] == marker(0));
  CHECK(leds[45 + 17] == marker(23));
  for (uint32_t i = 0; i < 30; i++) {
    const uint16_t physical = i < 12 ? 30 + i : 45 + (i - 12);
    CHECK(leds[physical] == marker(lwMirrorSourceIndex(i, 30, 24, false)));
  }
  CHECK(lwCopyMirroredZone(leds, 70, source, 1, target, 2, true) == 30);
  CHECK(leds[30] == marker(23));
  CHECK(leds[45 + 17] == marker(0));
  return true;
}

static bool mirrorCopySkipsUnusableRanges() {
  CRGB leds[20] = {};
  const TestRange source[2] = {{0, 5}, {18, 10}};  // second range runs off the canvas
  const TestRange target[1] = {{10, 5}};
  for (uint16_t i = 0; i < 5; i++) leds[i] = marker(i);
  CHECK(lwZoneLogicalLength(source, 2, 20) == 5);
  CHECK(lwCopyMirroredZone(leds, 20, source, 2, target, 1, false) == 5);
  for (uint16_t i = 0; i < 5; i++) CHECK(leds[10 + i] == marker(i));
  const TestRange empty[1] = {{0, 0}};
  CHECK(lwCopyMirroredZone(leds, 20, empty, 1, target, 1, false) == 0);
  CRGB* noLeds = nullptr;
  CHECK(lwCopyMirroredZone(noLeds, 20, source, 2, target, 1, false) == 0);
  return true;
}

static bool validationRules() {
  // zone 0 = side-1 [0,10), zone 1 = side-2 [10,20), zone 2 = on its own [20,25),
  // zone 3 overlaps zone 0.
  const TestZone zones[4] = {
      {{{0, 10}}, 1}, {{{10, 10}}, 1}, {{{20, 5}}, 1}, {{{5, 10}}, 1}};
  uint8_t bad = 0;

  uint8_t none[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(zones, 4, none, bad) == LwZoneMirrorError::None);

  uint8_t valid[4] = {LW_ZONE_NO_MIRROR, 0, 0, LW_ZONE_NO_MIRROR};  // one source, two mirrors
  CHECK(lwValidateZoneMirrors(zones, 4, valid, bad) == LwZoneMirrorError::None);

  uint8_t self[4] = {LW_ZONE_NO_MIRROR, 1, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(zones, 4, self, bad) == LwZoneMirrorError::SelfSource);
  CHECK(bad == 1);

  uint8_t chain[4] = {LW_ZONE_NO_MIRROR, 0, 1, LW_ZONE_NO_MIRROR};  // 2 -> 1 -> 0
  CHECK(lwValidateZoneMirrors(zones, 4, chain, bad) == LwZoneMirrorError::ChainedSource);
  CHECK(bad == 2);

  uint8_t loop[4] = {1, 0, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(zones, 4, loop, bad) == LwZoneMirrorError::ChainedSource);

  uint8_t missing[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_UNKNOWN_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(zones, 4, missing, bad) == LwZoneMirrorError::UnknownSource);
  CHECK(bad == 1);

  uint8_t outOfRange[4] = {LW_ZONE_NO_MIRROR, 9, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(zones, 4, outOfRange, bad) == LwZoneMirrorError::UnknownSource);

  uint8_t overlap[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 0};
  CHECK(lwValidateZoneMirrors(zones, 4, overlap, bad) == LwZoneMirrorError::OverlapsSource);
  CHECK(bad == 3);
  CHECK(std::strlen(lwZoneMirrorErrorText(LwZoneMirrorError::ChainedSource)) > 0);
  return true;
}

// Layer arrangements: a mirror reads a source-only zone whose ranges name a
// layer's whole line, though two other zones draw it (12 + 8 pixels). The
// mirror (10 pixels, on another output) reads the line first with first.
static bool sourceOnlyLineFeedsMirror() {
  CRGB leds[40] = {};
  const TestZone zones[4] = {
      {{{0, 12}}, 1},                        // player: the layer's own strips
      {{{20, 8}}, 1},                        // a sublayer with its own pattern
      {{{30, 10}}, 1},                       // the mirror layer
      {{{0, 12}, {20, 8}}, 2, LW_ZONE_FLAG_SOURCE_ONLY}};  // the whole source line
  for (uint16_t i = 0; i < 12; i++) leds[i] = marker(i);
  for (uint16_t i = 0; i < 8; i++) leds[20 + i] = marker(12 + i);
  CHECK(lwCopyMirroredZone(leds, 40, zones[3].ranges, zones[3].rangeCount,
                           zones[2].ranges, zones[2].rangeCount, false) == 10);
  for (uint16_t k = 0; k < 10; k++) {
    CHECK(leds[30 + k] == marker(lwMirrorSourceIndex(k, 10, 20, false)));
  }
  CHECK(leds[30] == marker(0));
  CHECK(leds[39] == marker(19));

  uint8_t bad = 0;
  uint8_t valid[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 3, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(zones, 4, valid, bad) == LwZoneMirrorError::None);
  uint8_t sourceOnlyMirrors[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 0};
  CHECK(lwValidateZoneMirrors(zones, 4, sourceOnlyMirrors, bad) ==
        LwZoneMirrorError::SourceOnlyMirrors);
  CHECK(bad == 3);
  CHECK(lwZoneSourceOnly(zones[3]));
  CHECK(!lwZoneSourceOnly(zones[0]));
  return true;
}


// ---- Zone sets (LightweaverZoneSymmetry.h) ----

static bool flatRangesDecodeStrictly() {
  TestRange out[LW_MAX_RANGES_PER_ZONE_TEST] = {};
  uint8_t count = 99;
  // One pair, and the exact-fit boundary.
  const int64_t one[] = {0, 41};
  CHECK(lwDecodeFlatRanges(one, 2, 41, out, 6, count) == LwFlatRangesError::None);
  CHECK(count == 1 && out[0].start == 0 && out[0].count == 41);
  // Six pairs, kept in order.
  const int64_t six[] = {0, 1, 10, 2, 20, 3, 30, 4, 40, 5, 50, 6};
  CHECK(lwDecodeFlatRanges(six, 12, 100, out, 6, count) == LwFlatRangesError::None);
  CHECK(count == 6 && out[0].start == 0 && out[3].start == 30 && out[3].count == 4 &&
        out[5].start == 50 && out[5].count == 6);
  // Every rejection leaves rangeCount at 0.
  const int64_t seven[] = {0, 1, 2, 1, 4, 1, 6, 1, 8, 1, 10, 1, 12, 1};
  CHECK(lwDecodeFlatRanges(seven, 14, 100, out, 6, count) == LwFlatRangesError::TooMany);
  CHECK(count == 0);
  CHECK(lwDecodeFlatRanges(one, 0, 41, out, 6, count) == LwFlatRangesError::Empty);
  CHECK(count == 0);
  const int64_t odd[] = {0, 5, 7};
  CHECK(lwDecodeFlatRanges(odd, 3, 41, out, 6, count) == LwFlatRangesError::OddLength);
  CHECK(count == 0);
  const int64_t negStart[] = {-1, 5};
  CHECK(lwDecodeFlatRanges(negStart, 2, 41, out, 6, count) == LwFlatRangesError::Negative);
  const int64_t negCount[] = {5, -5};
  CHECK(lwDecodeFlatRanges(negCount, 2, 41, out, 6, count) == LwFlatRangesError::Negative);
  const int64_t zero[] = {0, 5, 9, 0};
  CHECK(lwDecodeFlatRanges(zero, 4, 41, out, 6, count) == LwFlatRangesError::ZeroCount);
  CHECK(count == 0);
  const int64_t past[] = {40, 2};
  CHECK(lwDecodeFlatRanges(past, 2, 41, out, 6, count) == LwFlatRangesError::OutOfBounds);
  const int64_t huge[] = {70000, 1};  // would wrap a uint16_t if it were cast first
  CHECK(lwDecodeFlatRanges(huge, 2, 100000, out, 6, count) == LwFlatRangesError::None);
  CHECK(lwDecodeFlatRanges(huge, 2, 41, out, 6, count) == LwFlatRangesError::OutOfBounds);
  // A bad pair anywhere refuses the whole list and writes nothing.
  TestRange untouched[2] = {{7, 7}, {8, 8}};
  const int64_t lateBad[] = {0, 5, 40, 9};
  CHECK(lwDecodeFlatRanges(lateBad, 4, 41, untouched, 2, count) == LwFlatRangesError::OutOfBounds);
  CHECK(untouched[0].start == 7 && untouched[1].count == 8);
  CHECK(std::strlen(lwFlatRangesErrorText(LwFlatRangesError::NotInteger)) > 0);
  return true;
}

struct LiveZone {
  std::string id;
  std::string label;
  TestRange ranges[6];
  uint8_t rangeCount = 0;
  uint8_t mirrorSource = LW_ZONE_NO_MIRROR;
  uint8_t symmetryFlags = 0;
  std::string patternId = "aurora";
  float brightness = 1.0f;
  float speed = 1.0f;
  int16_t hueShift = 0;
  uint8_t customHue = 32;
  uint8_t customSaturation = 230;
  bool customBreathe = false;
  uint8_t breatheLowerPct = 85;
  uint8_t breatheUpperPct = 100;
  uint8_t breatheCycleSeconds = 9;
  bool customDrift = false;
  uint8_t driftHueMin = 0;
  uint8_t driftHueMax = 255;
  bool blackout = false;
};

struct SetZone {
  std::string id;
  TestRange ranges[6];
  uint8_t rangeCount = 0;
  uint8_t mirrorSource = LW_ZONE_NO_MIRROR;
  uint8_t symmetryFlags = 0;
};

static SetZone makeSetZone(const char* id, std::initializer_list<TestRange> ranges,
                           uint8_t mirror = LW_ZONE_NO_MIRROR, uint8_t flags = 0) {
  SetZone zone;
  zone.id = id;
  for (const TestRange& range : ranges) zone.ranges[zone.rangeCount++] = range;
  zone.mirrorSource = mirror;
  zone.symmetryFlags = flags;
  return zone;
}

static bool sameGeometry(const LiveZone& a, const LiveZone& b) {
  if (a.id != b.id || a.rangeCount != b.rangeCount || a.mirrorSource != b.mirrorSource ||
      a.symmetryFlags != b.symmetryFlags) {
    return false;
  }
  for (uint8_t r = 0; r < a.rangeCount; r++) {
    if (a.ranges[r].start != b.ranges[r].start || a.ranges[r].count != b.ranges[r].count) return false;
  }
  return true;
}

// Swapping to a set replaces geometry and resets appearance; going back to the
// base (saved before the swap, as main.cpp does) restores it exactly, and a set
// built from the base geometry reproduces that geometry too.
static bool applyZoneSetThenBackRestores() {
  LiveZone live[LW_MAX_ZONES_TEST];
  live[0].id = "base-a"; live[0].ranges[0] = {0, 20}; live[0].rangeCount = 1;
  live[0].patternId = "fire"; live[0].brightness = 0.4f; live[0].speed = 1.7f; live[0].blackout = true;
  live[1].id = "base-b"; live[1].ranges[0] = {20, 10}; live[1].ranges[1] = {40, 5};
  live[1].rangeCount = 2; live[1].mirrorSource = 0; live[1].symmetryFlags = LW_ZONE_FLAG_MIRROR_FLIP;
  live[2].id = "base-c"; live[2].ranges[0] = {50, 8}; live[2].rangeCount = 1;
  live[2].symmetryFlags = LW_ZONE_FLAG_SOURCE_ONLY;
  LiveZone saved[LW_MAX_ZONES_TEST];
  for (uint8_t i = 0; i < LW_MAX_ZONES_TEST; i++) saved[i] = live[i];

  const SetZone set[2] = {
      makeSetZone("layer-l3", {{0, 41}}, LW_ZONE_NO_MIRROR, LW_ZONE_FLAG_CONTINUOUS),
      makeSetZone("layer-l6", {{41, 5}, {50, 3}}, 0, LW_ZONE_FLAG_MIRROR_FLIP)};
  CHECK(lwApplyZoneSet(live, LW_MAX_ZONES_TEST, set, 2) == 2);
  CHECK(live[0].id == "layer-l3" && live[0].label == "layer-l3");
  CHECK(live[0].rangeCount == 1 && live[0].ranges[0].count == 41);
  CHECK(live[0].symmetryFlags == LW_ZONE_FLAG_CONTINUOUS);
  CHECK(live[1].id == "layer-l6" && live[1].rangeCount == 2 && live[1].ranges[1].start == 50);
  CHECK(live[1].mirrorSource == 0 && live[1].symmetryFlags == LW_ZONE_FLAG_MIRROR_FLIP);
  // Appearance is the default, not whatever the base zone had.
  CHECK(live[0].patternId == "aurora" && live[0].brightness == 1.0f && live[0].speed == 1.0f);
  CHECK(!live[0].blackout && live[0].customHue == 32 && live[0].driftHueMax == 255);
  // Zones past the set are emptied so nothing draws or reads them.
  CHECK(live[2].rangeCount == 0 && live[2].mirrorSource == LW_ZONE_NO_MIRROR &&
        live[2].symmetryFlags == 0);

  // Back to the base: a copy saved before the swap is exact.
  for (uint8_t i = 0; i < LW_MAX_ZONES_TEST; i++) live[i] = saved[i];
  CHECK(live[0].patternId == "fire" && live[0].blackout && live[1].mirrorSource == 0);

  // And a set carrying the base geometry reproduces it (appearance aside).
  SetZone baseSet[3];
  for (uint8_t i = 0; i < 3; i++) {
    baseSet[i].id = saved[i].id;
    for (uint8_t r = 0; r < saved[i].rangeCount; r++) baseSet[i].ranges[r] = saved[i].ranges[r];
    baseSet[i].rangeCount = saved[i].rangeCount;
    baseSet[i].mirrorSource = saved[i].mirrorSource;
    baseSet[i].symmetryFlags = saved[i].symmetryFlags;
  }
  LiveZone swapped[LW_MAX_ZONES_TEST];
  CHECK(lwApplyZoneSet(swapped, LW_MAX_ZONES_TEST, set, 2) == 2);
  CHECK(lwApplyZoneSet(swapped, LW_MAX_ZONES_TEST, baseSet, 3) == 3);
  for (uint8_t i = 0; i < 3; i++) CHECK(sameGeometry(swapped[i], saved[i]));

  // A set longer than the live capacity is clamped, never overrun.
  SetZone many[5];
  for (uint8_t i = 0; i < 5; i++) many[i] = makeSetZone("z", {{i, 1}});
  LiveZone small[3];
  CHECK(lwApplyZoneSet(small, 3, many, 5) == 3);
  return true;
}

// Mirror rules hold inside a set exactly as for live zones: unknown source,
// self, chain, overlap, source-only mirroring; a source-only line feeding a
// mirror is valid.
static bool mirrorValidationWithinASet() {
  SetZone set[4] = {
      makeSetZone("layer-l4", {{0, 11}}),                    // 0: drawn
      makeSetZone("layer-l5", {{11, 5}}),                    // 1: drawn
      makeSetZone("layer-l6", {{16, 20}}),                   // 2: the mirror
      makeSetZone("line-l4", {{0, 16}}, LW_ZONE_NO_MIRROR, LW_ZONE_FLAG_SOURCE_ONLY)};  // 3
  uint8_t bad = 0;
  uint8_t valid[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 3, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(set, 4, valid, bad) == LwZoneMirrorError::None);
  uint8_t self[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 2, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(set, 4, self, bad) == LwZoneMirrorError::SelfSource);
  CHECK(bad == 2);
  uint8_t unknown[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_UNKNOWN_MIRROR, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(set, 4, unknown, bad) == LwZoneMirrorError::UnknownSource);
  uint8_t outOfSet[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 7, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(set, 4, outOfSet, bad) == LwZoneMirrorError::UnknownSource);
  uint8_t chain[4] = {LW_ZONE_NO_MIRROR, 2, 3, LW_ZONE_NO_MIRROR};
  CHECK(lwValidateZoneMirrors(set, 4, chain, bad) == LwZoneMirrorError::ChainedSource);
  uint8_t overlap[4] = {LW_ZONE_NO_MIRROR, 0, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
  set[1].ranges[0] = {5, 5};  // now overlaps zone 0
  CHECK(lwValidateZoneMirrors(set, 4, overlap, bad) == LwZoneMirrorError::OverlapsSource);
  set[1].ranges[0] = {11, 5};
  uint8_t sourceOnlyMirrors[4] = {LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, 0};
  CHECK(lwValidateZoneMirrors(set, 4, sourceOnlyMirrors, bad) == LwZoneMirrorError::SourceOnlyMirrors);
  CHECK(bad == 3);
  return true;
}

// After a swap the mirror copy reads the NEW set's ranges: the old source
// pixels are never consulted even though they hold different colours.
static bool mirrorCopyAfterSwapReadsNewRanges() {
  CRGB leds[60] = {};
  LiveZone live[LW_MAX_ZONES_TEST];
  live[0].id = "old-source"; live[0].ranges[0] = {0, 10}; live[0].rangeCount = 1;
  live[1].id = "old-mirror"; live[1].ranges[0] = {10, 10}; live[1].rangeCount = 1;
  live[1].mirrorSource = 0;
  for (uint16_t i = 0; i < 10; i++) leds[i] = marker(100 + i);  // old source colours

  const SetZone set[2] = {makeSetZone("new-source", {{30, 6}, {40, 4}}),
                          makeSetZone("new-mirror", {{50, 5}}, 0, LW_ZONE_FLAG_MIRROR_FLIP)};
  CHECK(lwApplyZoneSet(live, LW_MAX_ZONES_TEST, set, 2) == 2);
  for (uint16_t i = 0; i < 6; i++) leds[30 + i] = marker(i);
  for (uint16_t i = 0; i < 4; i++) leds[40 + i] = marker(6 + i);  // new source line: 10 pixels
  CHECK(lwCopyMirroredZone(leds, 60, live[0].ranges, live[0].rangeCount, live[1].ranges,
                           live[1].rangeCount, (live[1].symmetryFlags & LW_ZONE_FLAG_MIRROR_FLIP) != 0) == 5);
  for (uint16_t k = 0; k < 5; k++) {
    // flip: target k reads stretched index 4-k of the 10-pixel source line.
    CHECK(leds[50 + k] == marker(lwMirrorSourceIndex(k, 5, 10, true)));
  }
  CHECK(leds[50] == marker(9));  // from the second range of the new source
  CHECK(leds[54] == marker(0));
  // Old geometry untouched: nothing was written over the old mirror's pixels.
  CHECK(leds[10] == CRGB());
  return true;
}

// Native procedural effects are rendered independently before the final GPIO
// copy. Cover both one selected part and each of the four in the same output.
static bool dividedOutputPlaybackDirections() {
  const char* names[] = {"meteor", "scanner", "chase", "rainbow", "sunset"};
  const uint16_t starts[] = {0, 11, 21, 31, 41};
  const uint16_t counts[] = {11, 10, 10, 10, 5};
  CRGB canvas[46] = {}, physical[46] = {};
  OutputConfig outputs[2];
  outputs[0].start = 0;
  outputs[0].pixels = 41;
  outputs[0].segmentCount = 4;
  outputs[1].start = 41;
  outputs[1].pixels = 5;
  outputs[1].segmentCount = 1;
  outputs[1].segments[0].count = 5;
  const auto identity = [](const CRGB& pixel) { return pixel; };

  for (uint8_t part = 0; part < 5; ++part) {
    PatternModifiers mods;
    // Select a frame with distinct first and last colors for every effect.
    bool asymmetric = false;
    for (uint32_t now = 137; now < 20000; now += 307) {
      CHECK(renderProceduralPattern(String(names[part]), canvas + starts[part], counts[part], now, mods));
      if (!(canvas[starts[part]] == canvas[starts[part] + counts[part] - 1])) {
        asymmetric = true;
        break;
      }
    }
    CHECK(asymmetric);
    if (part < 4) outputs[0].segments[part].count = counts[part];
  }

  for (const uint8_t mask : {0, 2, 15, 0}) {
    for (uint8_t part = 0; part < 4; ++part) outputs[0].segments[part].reversed = mask & (1U << part);
    CHECK(copyCanvasToPhysicalOutputs(physical, canvas, 46, outputs, 2, false, identity));
    for (uint8_t part = 0; part < 5; ++part) {
      const bool reversed = part < 4 && (mask & (1U << part));
      const uint16_t start = starts[part], count = counts[part];
      for (uint16_t led = 0; led < count; ++led) {
        CHECK(physical[start + led] == canvas[start + (reversed ? count - 1 - led : led)]);
      }
    }
    // A pre-ordered recording or explicit physical stream must bypass the
    // same permutation. Passing the physical result through is idempotent.
    CRGB received[46] = {};
    CHECK(copyCanvasToPhysicalOutputs(received, physical, 46, outputs, 2, true, identity));
    for (uint16_t led = 0; led < 46; ++led) CHECK(received[led] == physical[led]);
  }
  return true;
}

int main() {
  const bool ok = continuousIndexingSpansTwoRanges() && mirrorIndexMath() &&
                  mirrorCopyEqualLengths() && mirrorCopyStretches24To30() &&
                  mirrorCopySkipsUnusableRanges() && validationRules() && sourceOnlyLineFeedsMirror() &&
                  flatRangesDecodeStrictly() && applyZoneSetThenBackRestores() &&
                  mirrorValidationWithinASet() && mirrorCopyAfterSwapReadsNewRanges() &&
                  dividedOutputPlaybackDirections();
  if (!ok) return 1;
  std::printf("zone symmetry host tests: %d checks passed\n", checks);
  return 0;
}
