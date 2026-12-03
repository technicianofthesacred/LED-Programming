#pragma once

// Room-sound levels for shape patterns (capability soundLevels).
//
// Studio listens to the microphone and sends three numbers a few times a
// second: bass, mid and hi, each a byte. This is the card's side: it keeps the
// LAST packet as a target and eases the level it shows toward it. Nothing is
// stored, and a card nobody is talking to (no Studio tab, no microphone on
// the card) sees zero, so a shape look then plays its calm version.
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
#include <cstddef>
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
  // The card's own microphone (LightweaverMic.cpp, capability cardMic). A
  // Studio tab that is sending wins while its packets are fresh; the mic
  // fills in whenever no tab is listening.
  float micTarget[3] = {0, 0, 0};
  uint32_t lastMicMs = 0;
  bool micHeard = false;

  void acceptMic(uint8_t bass, uint8_t mid, uint8_t hi, uint32_t nowMs) {
    micTarget[0] = bass / 255.0f;
    micTarget[1] = mid / 255.0f;
    micTarget[2] = hi / 255.0f;
    lastMicMs = nowMs;
    micHeard = true;
  }

  bool studioFresh(uint32_t nowMs) const {
    return heard && (nowMs - lastPacketMs) <= kSoundLevelsHoldMs;
  }
  bool micFresh(uint32_t nowMs) const {
    return micHeard && (nowMs - lastMicMs) <= kSoundLevelsHoldMs;
  }
  // "studio", "card-mic" or "none": which source the levels follow now.
  const char* sourceName(uint32_t nowMs) const {
    if (studioFresh(nowMs)) return "studio";
    if (micFresh(nowMs)) return "card-mic";
    return "none";
  }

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
    const bool studio = studioFresh(nowMs);
    const bool mic = !studio && micFresh(nowMs);
    for (int band = 0; band < 3; band++) {
      const float goal = studio ? target[band] : (mic ? micTarget[band] : 0.0f);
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

// HTTP fallback body: {"l":[bass,mid,hi]} with three whole numbers 0..255 and
// nothing else (the route caps the body at 64 bytes before it is read). A tiny
// fixed-grammar parser, so the 10 Hz fallback allocates nothing.
constexpr size_t kSoundLevelsHttpMaxBodyBytes = 64;

inline bool soundLevelsParseJson(const char* text, size_t length, uint8_t out[3]) {
  if (text == nullptr || length == 0 || length > kSoundLevelsHttpMaxBodyBytes) return false;
  size_t at = 0;
  auto space = [&]() { while (at < length && (text[at] == ' ' || text[at] == '\t' || text[at] == '\r' || text[at] == '\n')) at++; };
  auto take = [&](char c) { space(); if (at < length && text[at] == c) { at++; return true; } return false; };
  auto number = [&](uint8_t& value) {
    space();
    uint32_t digits = 0, total = 0;
    while (at < length && text[at] >= '0' && text[at] <= '9') {
      total = total * 10 + static_cast<uint32_t>(text[at] - '0');
      at++;
      if (++digits > 3) return false;
    }
    if (digits == 0 || total > 255) return false;
    value = static_cast<uint8_t>(total);
    return true;
  };
  uint8_t values[3] = {0, 0, 0};
  if (!take('{') || !take('"') || !take('l') || !take('"') || !take(':') || !take('[')) return false;
  if (!number(values[0]) || !take(',') || !number(values[1]) || !take(',') || !number(values[2])) return false;
  if (!take(']') || !take('}')) return false;
  space();
  if (at != length) return false;
  out[0] = values[0]; out[1] = values[1]; out[2] = values[2];
  return true;
}

}  // namespace lightweaver
