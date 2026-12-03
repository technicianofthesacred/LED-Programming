// A slow look must glide, not tick. Renders each built-in pattern on a clock
// that advances 1 ms per frame (Speed 0.03 at the card's 30 fps) and checks
// that no LED channel ever jumps by more than a small amount between frames.
// Before the fractional phase, every LED stepped together once per `t / N`
// unit: a meteor head jumped a whole pixel (230 levels) in one frame.
#include <cassert>
#include <cstdio>
#include <algorithm>
#include <cstdlib>
#include "LightweaverPatterns.h"

KaleidoscopeSample sampleKaleidoscope(const KaleidoscopeMappingConfig*, uint16_t) {
  return KaleidoscopeSample{};
}
namespace lightweaver {
const NativeRecipe* findNativeRecipe(const char*) { return nullptr; }
}

struct Motion { int maxJump = 0; uint32_t frozenFrames = 0; };

// maxJump: the largest change of any channel between two frames.
// frozenFrames: frames identical to the one before. With whole-step phases
// a slow look froze for N-1 frames out of N and then moved every LED at once.
static Motion measureMotion(const char* pattern, PatternModifiers mods, uint32_t frames) {
  constexpr uint16_t kPixels = 60;
  CRGB previous[kPixels] = {};
  CRGB current[kPixels] = {};
  Motion motion;
  mods.hasPatternClock = true;
  for (uint32_t frame = 0; frame <= frames; frame++) {
    mods.patternClockMs = 500000U + frame;
    assert(renderProceduralPattern(String(pattern), current, kPixels, 500000U + frame, mods));
    if (frame) {
      bool moved = false;
      for (uint16_t i = 0; i < kPixels; i++) {
        const int jump = std::max({std::abs(int(current[i].r) - int(previous[i].r)),
                                   std::abs(int(current[i].g) - int(previous[i].g)),
                                   std::abs(int(current[i].b) - int(previous[i].b))});
        motion.maxJump = std::max(motion.maxJump, jump);
        if (jump) moved = true;
      }
      if (!moved) motion.frozenFrames++;
    }
    for (uint16_t i = 0; i < kPixels; i++) previous[i] = current[i];
  }
  return motion;
}

int main() {
  // Noise-driven looks (ember, fire, lava, candle, twinkle) use a hash stand-in
  // for inoise8 on the host, and sparkle, lightning, neon flicker, confetti and
  // blocks are discrete by design, so they are not measured here.
  // Scanner wraps from the far end back to the start by design, so its one
  // jump per pass is not measured either.
  struct Case { const char* pattern; int limit; bool movingHead; };
  const Case smooth[] = {
    {"aurora", 16, false}, {"plasma", 16, false}, {"ocean", 16, false}, {"ripple", 20, false},
    {"rainbow", 16, false}, {"meteor", 16, true}, {"chase", 16, true}, {"warp", 16, false},
    {"pulse-ring", 16, false}, {"bloom", 16, false}, {"calm", 16, false}, {"drift", 16, false},
    {"sunset", 16, false}, {"wave", 16, false}, {"breathe", 16, false},
    // A matrix stream's head and a heartbeat's beat arrive within one step on
    // purpose; at this clock the arrival is spread over 9 and 5 frames.
    {"matrix", 30, true}, {"heartbeat", 50, false},
  };
  int failures = 0;
  for (const Case& entry : smooth) {
    const Motion motion = measureMotion(entry.pattern, PatternModifiers{}, 4000);
    std::printf("%-11s max step per frame %3d (limit %d), frozen frames %4u of 4000\n",
                entry.pattern, motion.maxJump, entry.limit, motion.frozenFrames);
    if (motion.maxJump > entry.limit) failures++;
    // A moving head must move every frame. (Colour fields can still hold a
    // frame where no LED reaches its next 8-bit level; that is the strip's own
    // resolution, not the clock.)
    if (entry.movingHead && motion.frozenFrames > 100) failures++;
  }
  PatternModifiers drift;
  drift.customDrift = true;
  drift.driftHueMin = 0;
  drift.driftHueMax = 255;
  const Motion driftMotion = measureMotion("custom-color", drift, 4000);
  std::printf("%-11s max step per frame %3d, frozen frames %4u of 4000\n", "drift-hue",
              driftMotion.maxJump, driftMotion.frozenFrames);
  if (driftMotion.maxJump > 4) failures++;
  std::fflush(stdout);
  assert(failures == 0);
  return 0;
}
