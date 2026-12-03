// Runs the shipped LightweaverSoundLevels.h on a host: the last packet is the
// target, silence after 300 ms, one-pole attack (60 ms) and release (200 ms),
// no output until something is heard, millis() wrap, the 8-byte WebSocket
// frame and the HTTP fallback body.

#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>

#include "LightweaverSoundLevels.h"

using namespace lightweaver;

namespace {

// Drives tick() at ~30 fps like renderCurrentLook, sending packets at 30 Hz
// until `packetsUntilMs`, and returns the bands at `untilMs`.
ShapeBands run(SoundLevels& levels, uint8_t b, uint8_t m, uint8_t h, uint32_t packetsUntilMs,
               uint32_t untilMs, uint32_t startMs = 0) {
  ShapeBands bands{0, 0, 0};
  for (uint32_t step = 0; step <= untilMs; step += 33) {
    const uint32_t t = startMs + step;  // wraps like millis()
    if (step <= packetsUntilMs) levels.accept(b, m, h, t);
    bands = levels.tick(t);
  }
  return bands;
}

void neverHeardIsSilent() {
  SoundLevels levels;
  for (uint32_t t = 0; t < 5000; t += 33) {
    const ShapeBands bands = levels.tick(t);
    assert(bands.bass == 0.0f && bands.mid == 0.0f && bands.hi == 0.0f);
  }
}

void attackReachesNinetyPercentWithin150ms() {
  SoundLevels levels;
  levels.tick(0);
  levels.accept(255, 128, 0, 0);
  ShapeBands bands = levels.tick(0);
  assert(bands.bass < 0.1f);                       // no jump: it eases
  for (uint32_t t = 33; t <= 150; t += 33) {
    levels.accept(255, 128, 0, t);
    bands = levels.tick(t);
  }
  // 4 ticks reach 132 ms, 5 reach 165; check at the 150 ms mark by exact maths.
  SoundLevels exact;
  exact.tick(0);
  exact.accept(255, 255, 255, 0);
  exact.tick(150);
  assert(exact.current().bass >= 0.9f);
  assert(bands.bass > 0.85f && bands.bass < 1.0f);
  assert(bands.mid > 0.4f && bands.mid < 0.5f);    // 128/255 = 0.502, still rising
  assert(bands.hi == 0.0f);
}

void decaysToSilenceWithinOneSecond() {
  SoundLevels levels;
  // Loud for a second, then the last packet at t = 1000 ms.
  run(levels, 255, 255, 255, 990, 990);
  levels.accept(255, 255, 255, 1000);
  ShapeBands bands = levels.tick(1000);
  assert(bands.bass > 0.95f);
  uint32_t t = 1000;
  float previous = bands.bass;
  bool holding = true;
  for (t = 1033; t <= 2000; t += 33) {
    bands = levels.tick(t);
    if (t - 1000 <= 300) {
      assert(bands.bass >= previous - 0.0001f);    // held at the target for 300 ms
    } else if (holding) {
      holding = false;
    }
    assert(bands.bass <= previous + 0.0001f);       // never rises again
    previous = bands.bass;
  }
  assert(bands.bass < 0.01f && bands.mid < 0.01f && bands.hi < 0.01f);  // within 1 s of the last packet
  assert(bands.bass == 0.0f);                        // and exactly silent
  // Silence is reached shortly after 0.9 s, not instantly.
  SoundLevels again;
  run(again, 255, 255, 255, 990, 990);
  again.accept(255, 255, 255, 1000);
  again.tick(1000);
  float at400 = 0, at700 = 0, at1000 = 1;
  for (uint32_t t = 1010; t <= 2000; t += 10) {
    const float bass = again.tick(t).bass;
    if (t == 1400) at400 = bass;
    if (t == 1700) at700 = bass;
    if (t == 2000) at1000 = bass;
  }
  assert(at400 > 0.5f && at400 < 0.7f);   // 100 ms into the release (held until 300 ms)
  assert(at700 > 0.05f && at700 < 0.2f);   // 400 ms into the release, not yet snapped
  assert(at1000 == 0.0f);
}

void lastPacketIsTheTarget() {
  SoundLevels levels;
  run(levels, 255, 0, 0, 600, 600);
  assert(levels.current().bass > 0.95f);
  // A quieter packet becomes the new target and the level falls toward it.
  ShapeBands bands = run(levels, 51, 0, 0, 1000, 1000, 700);
  assert(bands.bass > 0.19f && bands.bass < 0.21f);  // 51/255 = 0.2
}

void independentOfTickRate() {
  SoundLevels fast, slow;
  fast.tick(0); slow.tick(0);
  fast.accept(255, 255, 255, 0); slow.accept(255, 255, 255, 0);
  for (uint32_t t = 5; t <= 100; t += 5) fast.tick(t);
  slow.tick(100);
  assert(std::fabs(fast.current().bass - slow.current().bass) < 0.002f);
}

void survivesMillisWrap() {
  SoundLevels levels;
  const uint32_t start = 0xFFFFFF00u;
  ShapeBands bands = run(levels, 255, 255, 255, 400, 400, start);  // crosses 2^32
  assert(bands.bass > 0.95f);
  assert(levels.tick(start + 400 + 1200).bass == 0.0f);
}

void webSocketFrame() {
  SoundLevels& live = soundLevels();
  live = SoundLevels{};
  const uint8_t good[8] = {'L', 'S', 1, 7, 255, 128, 3, 0};
  assert(soundLevelsAcceptFrame(good, 8, 1000));
  assert(live.target[0] == 1.0f && live.target[2] == 3 / 255.0f && live.lastPacketMs == 1000);
  live = SoundLevels{};
  const uint8_t badMagic[8] = {'X', 'S', 1, 0, 9, 9, 9, 0};
  const uint8_t badVersion[8] = {'L', 'S', 2, 0, 9, 9, 9, 0};
  assert(!soundLevelsAcceptFrame(badMagic, 8, 1) && !soundLevelsAcceptFrame(badVersion, 8, 1));
  assert(!soundLevelsAcceptFrame(good, 7, 1) && !soundLevelsAcceptFrame(good, 9, 1));
  assert(!soundLevelsAcceptFrame(nullptr, 8, 1));
  assert(!live.heard && live.target[0] == 0.0f);   // nothing malformed is ever kept
}

void httpBody() {
  uint8_t out[3] = {9, 9, 9};
  auto parse = [&](const std::string& body) { return soundLevelsParseJson(body.data(), body.size(), out); };
  assert(parse("{\"l\":[0,128,255]}") && out[0] == 0 && out[1] == 128 && out[2] == 255);
  assert(parse(" { \"l\" : [ 1 , 2 , 3 ] } \n") && out[2] == 3);
  const uint8_t keep[3] = {out[0], out[1], out[2]};
  for (const char* bad : {"", "{}", "{\"l\":[1,2]}", "{\"l\":[1,2,3,4]}", "{\"l\":[256,0,0]}", "{\"l\":[-1,0,0]}",
                          "{\"l\":[1.5,0,0]}", "{\"l\":[1,2,3]}x", "{\"x\":[1,2,3]}", "{\"l\":[0001,0,0]}",
                          "[1,2,3]", "{\"l\":[\"1\",2,3]}", "{\"l\":[1,2,3],\"m\":1}"}) {
    assert(!parse(bad));
  }
  assert(out[0] == keep[0] && out[1] == keep[1] && out[2] == keep[2]);  // a refusal never writes
  assert(!soundLevelsParseJson(nullptr, 5, out));
  // The cap: 64 bytes is the most a body may be.
  std::string padded = "{\"l\":[1,2,3]";
  padded.append(64 - padded.size() - 1, ' ');
  padded += "}";
  assert(padded.size() == 64 && parse(padded));
  assert(!parse(padded + " "));
  assert(kSoundLevelsHttpMaxBodyBytes == 64);
}

}  // namespace

int main() {
  neverHeardIsSilent();
  attackReachesNinetyPercentWithin150ms();
  decaysToSilenceWithinOneSecond();
  lastPacketIsTheTarget();
  independentOfTickRate();
  survivesMillisWrap();
  webSocketFrame();
  httpBody();
  std::puts("sound levels host checks passed");
  return 0;
}
