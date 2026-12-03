// Host test for the card microphone maths (LightweaverMicBands.h) and the
// mic source in LightweaverSoundLevels.h. Built and run by mic-bands.mjs.
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "LightweaverMicBands.h"
#include "LightweaverSoundLevels.h"

using namespace lightweaver;

static int failures = 0;
#define CHECK(cond, msg) do { if (!(cond)) { std::fprintf(stderr, "FAIL: %s (%s:%d)\n", msg, __FILE__, __LINE__); failures++; } } while (0)

// One block of interleaved words: tone on `slot`, the other slot flat zero.
// INMP441 puts 24 bits in the top of a 32-bit word.
static void tone(std::vector<int32_t>& words, int slot, float hz, float amp, size_t& phase) {
  words.assign(kMicBlockFrames * 2, 0);
  for (size_t i = 0; i < kMicBlockFrames; i++, phase++) {
    const float x = amp * std::sin(2.0f * 3.14159265f * hz * static_cast<float>(phase) / kMicSampleRate);
    words[i * 2 + slot] = static_cast<int32_t>(x * 8388607.0f) * 256;
  }
}

static void run(MicBands& bands, int slot, float hz, float amp, int blocks, size_t& phase) {
  std::vector<int32_t> words;
  for (int b = 0; b < blocks; b++) {
    tone(words, slot, hz, amp, phase);
    bands.process(words.data(), kMicBlockFrames);
  }
}

int main() {
  // Unwired: every word flat. Unknown at first, absent after about 2 s.
  {
    MicBands bands;
    std::vector<int32_t> flat(kMicBlockFrames * 2, 0);
    for (uint32_t i = 0; i + 1 < kMicAbsentBlocks; i++) bands.process(flat.data(), kMicBlockFrames);
    CHECK(bands.presence == MicPresence::Unknown, "flat data stays unknown before the absent window");
    bands.process(flat.data(), kMicBlockFrames);
    CHECK(bands.presence == MicPresence::Absent, "flat data for the whole window reads absent");
    CHECK(bands.out[0] == 0 && bands.out[1] == 0 && bands.out[2] == 0, "absent mic gives zero levels");
    CHECK(std::strcmp(micPresenceName(bands.presence), "absent") == 0, "absent name");
    std::vector<int32_t> allOnes(kMicBlockFrames * 2, -1);
    MicBands floating;
    for (uint32_t i = 0; i < kMicAbsentBlocks; i++) floating.process(allOnes.data(), kMicBlockFrames);
    CHECK(floating.presence == MicPresence::Absent, "a pin stuck high also reads absent");
  }

  // A quiet room, then a bass hit on the LEFT slot: bass rises, slot 0 chosen,
  // highs stay lower than bass.
  {
    MicBands bands;
    size_t phase = 0;
    run(bands, 0, 80.0f, 0.001f, 60, phase);
    CHECK(bands.presence == MicPresence::Present, "a signal makes the mic present");
    CHECK(bands.slot == 0, "the left slot carries the signal");
    CHECK(bands.out[0] < 40, "a steady quiet room does not fill the bass range");
    run(bands, 0, 80.0f, 0.3f, 8, phase);
    CHECK(bands.out[0] > 200, "a loud bass note fills the bass range");
    CHECK(bands.out[0] > bands.out[2], "bass outweighs highs for an 80 Hz note");
  }

  // A high tone on the RIGHT slot (L/R pin tied high): highs rise, slot 1.
  {
    MicBands bands;
    size_t phase = 0;
    run(bands, 1, 6000.0f, 0.001f, 60, phase);
    CHECK(bands.slot == 1, "the right slot is used when only it carries signal");
    run(bands, 1, 6000.0f, 0.3f, 8, phase);
    CHECK(bands.out[2] > 200, "a loud high tone fills the hi range");
    CHECK(bands.out[2] > bands.out[0], "highs outweigh bass for a 6 kHz tone");
  }

  // After a loud moment the range adapts: the same quiet level reads low.
  {
    MicBands bands;
    size_t phase = 0;
    run(bands, 0, 1000.0f, 0.2f, 20, phase);
    run(bands, 0, 1000.0f, 0.002f, 40, phase);
    CHECK(bands.out[1] < 60, "quiet after loud reads low");
  }

  // Sources: a fresh Studio packet wins; the mic fills in when Studio is stale.
  {
    SoundLevels levels;
    uint32_t now = 1000;
    levels.acceptMic(255, 255, 255, now);
    CHECK(std::strcmp(levels.sourceName(now), "card-mic") == 0, "mic alone is the source");
    for (int i = 0; i < 30; i++) { now += 33; levels.acceptMic(255, 255, 255, now); levels.tick(now); }
    CHECK(levels.current().bass > 0.9f, "the mic drives the levels with no Studio tab");
    levels.accept(0, 0, 0, now);
    CHECK(std::strcmp(levels.sourceName(now), "studio") == 0, "a fresh Studio packet wins");
    for (int i = 0; i < 40; i++) { now += 33; levels.accept(0, 0, 0, now); levels.acceptMic(255, 255, 255, now); levels.tick(now); }
    CHECK(levels.current().bass == 0.0f, "Studio's silence overrides the mic while the tab sends");
    for (int i = 0; i < 40; i++) { now += 33; levels.acceptMic(255, 255, 255, now); levels.tick(now); }
    CHECK(std::strcmp(levels.sourceName(now), "card-mic") == 0, "the mic takes back over after the tab stops");
    CHECK(levels.current().bass > 0.9f, "levels follow the mic again");
    now += 1000;
    levels.tick(now);
    CHECK(std::strcmp(levels.sourceName(now), "none") == 0, "nothing fresh is none");
  }

  if (failures) { std::fprintf(stderr, "%d mic-bands checks failed\n", failures); return 1; }
  std::printf("mic-bands host checks passed\n");
  return 0;
}
