#pragma once

// Room-sound levels for shape patterns (capability soundLevels).
//
// Studio listens to the microphone and sends three numbers a few times a
// second: bass, mid and hi, each a byte. This is the card's side: it keeps the
// LAST packet as a target and eases the level it shows toward it. Nothing is
// stored, and a card nobody is talking to (no Studio tab, no microphone) sees
// zero, so a shape look then plays its calm version.
//
// Arduino-free (<cmath>, <cstdint>), host-tested by tests/sound-levels.mjs.
//
//  - target = the last packet (byte / 255); with no packet for 300 ms the
//    target is 0, so a closed tab does not leave the piece pulsing.
//  - one-pole smoothing toward the target: attack tau 60 ms (rising), release
//    tau 200 ms (falling). dt-based, so the result does not depend on how
//    often tick() is called.
//  - a level that has fallen under 5% with a zero target snaps to 0, so
//    "silent" is exactly zero about 0.9 s after the last packet.
//  - bands never reach a clock: they only scale brightness and size in the
//    shape renderer (ShapeFrame is a function of time and params alone).

#include <cmath>
#include <cstdint>

#include "LightweaverShapePatterns.h"

namespace lightweaver {

constexpr uint32_t kSoundLevelsHoldMs = 300;
constexpr float kSoundLevelsAttackMs = 60.0f;
constexpr float kSoundLevelsReleaseMs = 200.0f;
constexpr float kSoundLevelsSilenceFloor = 0.05f;

struct SoundLevels {
  float target[3] = {0, 0, 0};
  float level[3] = {0, 0, 0};
  uint32_t lastPacketMs = 0;
  uint32_t lastTickMs = 0;
  bool heard = false;      // a packet has ever arrived
  bool ticked = false;

  void accept(uint8_t bass, uint8_t mid, uint8_t hi, uint32_t nowMs) {
    target[0] = bass / 255.0f;
    target[1] = mid / 255.0f;
    target[2] = hi / 255.0f;
    lastPacketMs = nowMs;
    heard = true;
  }

  // Advance to nowMs (call once per rendered frame) and return the bands.
  ShapeBands tick(uint32_t nowMs) {
    const uint32_t dtMs = ticked ? nowMs - lastTickMs : 0;  // wrap-safe
    lastTickMs = nowMs;
    ticked = true;
    const bool stale = !heard || (nowMs - lastPacketMs) > kSoundLevelsHoldMs;
    for (int band = 0; band < 3; band++) {
      const float goal = stale ? 0.0f : target[band];
      const float tau = goal > level[band] ? kSoundLevelsAttackMs : kSoundLevelsReleaseMs;
      const float alpha = 1.0f - std::exp(-static_cast<float>(dtMs) / tau);
      level[band] += (goal - level[band]) * alpha;
      if (goal == 0.0f && level[band] < kSoundLevelsSilenceFloor) level[band] = 0.0f;
      if (level[band] > 1.0f) level[band] = 1.0f;
    }
    return ShapeBands{level[0], level[1], level[2]};
  }

  ShapeBands current() const { return ShapeBands{level[0], level[1], level[2]}; }
};

inline SoundLevels& soundLevels() {
  static SoundLevels levels;
  return levels;
}

// The 8-byte WebSocket frame: 'L','S',1,seq,bass,mid,hi,0. Returns true and
// accepts the levels when it is well formed; anything else is ignored.
inline bool soundLevelsAcceptFrame(const uint8_t* data, uint32_t length, uint32_t nowMs) {
  if (data == nullptr || length != 8 || data[0] != 'L' || data[1] != 'S' || data[2] != 1) return false;
  soundLevels().accept(data[4], data[5], data[6], nowMs);
  return true;
}

}  // namespace lightweaver
