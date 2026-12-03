#pragma once

// The card's own microphone (capability cardMic): an INMP441 I2S module on
// GPIO 39 (SCK), 40 (WS) and 42 (SD). This file is the maths only. It turns
// blocks of raw 32-bit I2S words into the same three bytes Studio sends
// (bass, mid, hi), so the shape patterns cannot tell the two sources apart.
//
// Arduino-free (<cmath>, <cstdint>), host-tested by tests/mic-bands.mjs.
//
//  - Both I2S slots are read. The INMP441 talks on the left slot when its L/R
//    pin is tied low and on the right when tied high; whichever slot carries
//    signal is used, so either wiring works.
//  - A 24-bit sample sits in the top of each 32-bit word. A one-pole DC
//    blocker removes the module's offset, then three RBJ biquads split the
//    signal: low-pass 180 Hz (bass), band-pass 1 kHz (mid), high-pass 4 kHz
//    (hi).
//  - Each block's band RMS becomes decibels and is placed between a slowly
//    falling peak and a slowly rising floor, so a quiet living room and a
//    loud gallery both use the whole 0..255 range. The span never drops
//    below 24 dB, so room hiss alone cannot fill it.
//  - Presence: a slot that is exactly flat (all words equal, which is what an
//    unwired data pin reads) counts as silent hardware. After
//    kMicAbsentBlocks flat blocks in a row on both slots the mic is reported
//    absent; one block with real variation makes it present.

#include <cmath>
#include <cstddef>
#include <cstdint>

namespace lightweaver {

constexpr uint32_t kMicSampleRate = 16000;
constexpr size_t kMicBlockFrames = 256;          // 16 ms per block
constexpr uint32_t kMicAbsentBlocks = 125;       // about 2 s of flat data
constexpr float kMicMinSpanDb = 24.0f;
constexpr float kMicPeakFallDbPerSecond = 3.0f;  // a loud moment fades over ~10 s
constexpr float kMicFloorRiseDbPerSecond = 1.0f;
constexpr float kMicSilenceDb = -100.0f;

enum class MicPresence : uint8_t { Unknown = 0, Present = 1, Absent = 2 };

struct MicBiquad {
  float b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
  float z1 = 0, z2 = 0;

  float run(float x) {
    const float y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    return y;
  }

  // RBJ cookbook. kind: 0 low-pass, 1 band-pass (constant 0 dB peak), 2 high-pass.
  static MicBiquad design(int kind, float hz, float q, float rate) {
    const float w = 2.0f * 3.14159265f * hz / rate;
    const float cw = std::cos(w);
    const float alpha = std::sin(w) / (2.0f * q);
    const float a0 = 1.0f + alpha;
    MicBiquad f;
    if (kind == 0) {
      f.b0 = (1.0f - cw) / 2.0f; f.b1 = 1.0f - cw; f.b2 = (1.0f - cw) / 2.0f;
    } else if (kind == 1) {
      f.b0 = alpha; f.b1 = 0.0f; f.b2 = -alpha;
    } else {
      f.b0 = (1.0f + cw) / 2.0f; f.b1 = -(1.0f + cw); f.b2 = (1.0f + cw) / 2.0f;
    }
    f.a1 = -2.0f * cw;
    f.a2 = 1.0f - alpha;
    f.b0 /= a0; f.b1 /= a0; f.b2 /= a0; f.a1 /= a0; f.a2 /= a0;
    return f;
  }
};

struct MicBandRange {
  float peakDb = kMicSilenceDb;
  float floorDb = 0.0f;
  bool primed = false;

  // Place one block's level in the running range and return 0..1.
  float place(float db, float blockSeconds) {
    if (!primed) {
      peakDb = db;
      floorDb = db;
      primed = true;
    }
    peakDb -= kMicPeakFallDbPerSecond * blockSeconds;
    floorDb += kMicFloorRiseDbPerSecond * blockSeconds;
    if (db > peakDb) peakDb = db;
    if (db < floorDb) floorDb = db;
    float top = peakDb;
    if (top - floorDb < kMicMinSpanDb) top = floorDb + kMicMinSpanDb;
    float value = (db - floorDb) / (top - floorDb);
    if (value < 0.0f) value = 0.0f;
    if (value > 1.0f) value = 1.0f;
    return value;
  }
};

struct MicBands {
  MicBiquad bass = MicBiquad::design(0, 180.0f, 0.707f, kMicSampleRate);
  MicBiquad mid = MicBiquad::design(1, 1000.0f, 0.7f, kMicSampleRate);
  MicBiquad hi = MicBiquad::design(2, 4000.0f, 0.707f, kMicSampleRate);
  MicBandRange range[3];
  float dcIn = 0.0f, dcOut = 0.0f;
  uint32_t flatBlocks = 0;
  MicPresence presence = MicPresence::Unknown;
  int slot = -1;  // 0 left, 1 right, -1 not chosen yet
  uint8_t out[3] = {0, 0, 0};

  // words: interleaved left/right 32-bit I2S words, frames pairs of them.
  // Returns true when the block produced new levels in out[].
  bool process(const int32_t* words, size_t frames) {
    if (words == nullptr || frames == 0) return false;
    bool varies[2] = {false, false};
    double energy[2] = {0.0, 0.0};
    for (int s = 0; s < 2; s++) {
      const int32_t first = words[s];
      double sum = 0.0;
      for (size_t i = 0; i < frames; i++) {
        const int32_t w = words[i * 2 + s];
        if (w != first) varies[s] = true;
        sum += static_cast<double>(w >> 8);
      }
      const double mean = sum / static_cast<double>(frames);
      for (size_t i = 0; i < frames; i++) {
        const double d = static_cast<double>(words[i * 2 + s] >> 8) - mean;
        energy[s] += d * d;
      }
    }

    if (!varies[0] && !varies[1]) {
      if (flatBlocks < kMicAbsentBlocks) flatBlocks++;
      if (flatBlocks >= kMicAbsentBlocks) presence = MicPresence::Absent;
      out[0] = out[1] = out[2] = 0;
      return presence != MicPresence::Absent;
    }
    flatBlocks = 0;
    presence = MicPresence::Present;
    const int pick = (varies[1] && (!varies[0] || energy[1] > energy[0])) ? 1 : 0;
    if (pick != slot) {
      slot = pick;
      dcIn = dcOut = 0.0f;
    }

    float sq[3] = {0, 0, 0};
    for (size_t i = 0; i < frames; i++) {
      const float x = static_cast<float>(words[i * 2 + slot] >> 8) / 8388608.0f;
      // DC blocker, pole 0.995 (about 13 Hz at 16 kHz).
      const float y = x - dcIn + 0.995f * dcOut;
      dcIn = x;
      dcOut = y;
      const float b = bass.run(y), m = mid.run(y), h = hi.run(y);
      sq[0] += b * b; sq[1] += m * m; sq[2] += h * h;
    }
    const float blockSeconds = static_cast<float>(frames) / static_cast<float>(kMicSampleRate);
    for (int band = 0; band < 3; band++) {
      const float rms = std::sqrt(sq[band] / static_cast<float>(frames));
      const float db = rms > 1e-7f ? 20.0f * std::log10(rms) : kMicSilenceDb;
      const float v = range[band].place(db, blockSeconds);
      out[band] = static_cast<uint8_t>(v * 255.0f + 0.5f);
    }
    return true;
  }
};

inline const char* micPresenceName(MicPresence presence) {
  switch (presence) {
    case MicPresence::Present: return "listening";
    case MicPresence::Absent: return "absent";
    default: return "starting";
  }
}

}  // namespace lightweaver
