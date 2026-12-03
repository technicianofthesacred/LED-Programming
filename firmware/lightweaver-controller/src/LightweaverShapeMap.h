#pragma once

// The LED position table shape patterns read, and the card's one copy of it.
//
// Arduino-free on purpose (the Studio writer is lightweaver/src/lib/
// cardShapeMap.js; tests/shape-map.mjs runs this header on a host).
//
// FORMAT "LWPOS1", little-endian: 32-byte header ("LWPOS", 0x01, u16 count,
// u16 flags = 0, 22 zero bytes), then count x { u16 x, u16 y } with
// value / 65535 in 0..1. 0xFFFF,0xFFFF marks a pixel that is not in the
// artwork; it is drawn black.
//
// ORDER. The file is in PHYSICAL order (output by output, run by run, in wire
// order). The card renders in LOGICAL order and copyLogicalToPhysicalLeds()
// reverses each reversed segment afterwards, so the table is mapped to logical
// order ONCE at load by reversing the same segments. forEachReversedSegment
// is the one walk of those segments; the colour-journey phase mapping uses it
// too, so the two can never disagree about which segments flip.

#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

#include "LightweaverShapePatterns.h"

namespace lightweaver {

constexpr size_t kShapeMapHeaderBytes = 32;
constexpr size_t kShapeMapRecordBytes = 4;
constexpr uint16_t kShapeMapMaxPixels = 16384;
constexpr size_t kShapeMapMaxFileBytes = kShapeMapHeaderBytes + kShapeMapRecordBytes * kShapeMapMaxPixels;

// True when `header` (32 bytes) heads a well-formed LWPOS1 file of fileBytes
// bytes. `count` is set to the light count on success.
inline bool shapeMapHeaderValid(const uint8_t* header, size_t fileBytes, uint16_t& count) {
  static const uint8_t magic[6] = {0x4c, 0x57, 0x50, 0x4f, 0x53, 0x01};  // "LWPOS" + 1
  if (header == nullptr || std::memcmp(header, magic, sizeof(magic)) != 0) return false;
  const uint16_t lights = static_cast<uint16_t>(header[6] | (header[7] << 8));
  const uint16_t flags = static_cast<uint16_t>(header[8] | (header[9] << 8));
  if (flags != 0 || lights < 1 || lights > kShapeMapMaxPixels) return false;
  for (size_t index = 10; index < kShapeMapHeaderBytes; index++) {
    if (header[index] != 0) return false;
  }
  if (fileBytes != kShapeMapHeaderBytes + kShapeMapRecordBytes * lights) return false;
  count = lights;
  return true;
}

// Inactive pixels carry x = -1; every active pixel has x in 0..1.
inline bool shapePixelActive(const ShapePixel& pixel) { return pixel.x >= 0.0f; }

// Decodes `records` 4-byte records into out[].
inline void shapeMapDecodeRecords(const uint8_t* bytes, size_t records, ShapePixel* out) {
  for (size_t index = 0; index < records; index++) {
    const uint8_t* record = bytes + index * kShapeMapRecordBytes;
    const uint16_t x = static_cast<uint16_t>(record[0] | (record[1] << 8));
    const uint16_t y = static_cast<uint16_t>(record[2] | (record[3] << 8));
    if (x == 0xFFFF && y == 0xFFFF) out[index] = ShapePixel{-1.0f, -1.0f, 0.0f, 0.0f};
    else out[index] = shapePixelFromU16(x, y);
  }
}

// Calls fn(start, count) for every reversed segment (count > 1) of the wiring,
// in output order. Config is RuntimeConfig, or any type with outputCount,
// outputs[].start / segmentCount / segments[].count / .reversed.
template <typename Config, typename Fn>
inline void forEachReversedSegment(const Config& config, Fn&& fn) {
  for (uint8_t outputIndex = 0; outputIndex < config.outputCount; outputIndex++) {
    const auto& output = config.outputs[outputIndex];
    uint16_t segmentStart = output.start;
    for (uint8_t segmentIndex = 0; segmentIndex < output.segmentCount; segmentIndex++) {
      const auto& segment = output.segments[segmentIndex];
      if (segment.reversed && segment.count > 1) fn(segmentStart, segment.count);
      segmentStart = static_cast<uint16_t>(segmentStart + segment.count);
    }
  }
}

inline void shapeMapReverseRun(ShapePixel* pixels, uint16_t total, uint16_t start, uint16_t count) {
  if (pixels == nullptr || count < 2 || start >= total ||
      static_cast<uint32_t>(start) + count > total) return;
  for (uint16_t left = start, right = static_cast<uint16_t>(start + count - 1); left < right;
       left++, right--) {
    const ShapePixel swap = pixels[left];
    pixels[left] = pixels[right];
    pixels[right] = swap;
  }
}

// Physical-order table -> logical order, in place.
template <typename Config>
inline void shapeMapToLogical(ShapePixel* pixels, uint16_t total, const Config& config) {
  forEachReversedSegment(config, [&](uint16_t start, uint16_t count) {
    shapeMapReverseRun(pixels, total, start, count);
  });
}

// A short digest of which segments the table was flipped for, so a wiring
// change that keeps the same table file still reloads it.
template <typename Config>
inline uint32_t shapeMapLayoutKey(const Config& config) {
  uint32_t key = 2166136261u;
  forEachReversedSegment(config, [&](uint16_t start, uint16_t count) {
    key = (key ^ start) * 16777619u;
    key = (key ^ count) * 16777619u;
  });
  return key;
}

enum class ShapeMapStatus : uint8_t { None, Missing, Ready };

inline const char* shapeMapStatusName(ShapeMapStatus status) {
  return status == ShapeMapStatus::Ready ? "ready"
       : status == ShapeMapStatus::Missing ? "missing" : "none";
}

// The card's one table. Memory is PSRAM when the card has it; the loader
// (LightweaverMedia.cpp) allocates and hands the buffer over to shapeMapSwap.
struct ShapeMapState {
  ShapePixel* pixels = nullptr;
  uint16_t count = 0;
  char sha[65] = {};
  uint32_t layoutKey = 0;
  // Set when the config changed or a table file was just committed; the loader
  // service clears it after one attempt.
  bool needsLoad = false;
  uint32_t renderMicros = 0;
  bool renderMicrosSeen = false;
};

inline ShapeMapState& shapeMapState() {
  static ShapeMapState state;
  return state;
}

// Takes ownership of `pixels` (malloc family); frees the table it replaces.
inline void shapeMapSwap(ShapePixel* pixels, uint16_t count, const char* sha, uint32_t layoutKey) {
  ShapeMapState& state = shapeMapState();
  ShapePixel* old = state.pixels;
  state.pixels = pixels;
  state.count = pixels ? count : 0;
  state.layoutKey = layoutKey;
  std::memset(state.sha, 0, sizeof(state.sha));
  if (pixels && sha) std::strncpy(state.sha, sha, 64);
  std::free(old);
}

// none = the config names no table; ready = the named table is loaded; else
// missing.
inline ShapeMapStatus shapeMapStatusFor(const char* configSha) {
  if (configSha == nullptr || configSha[0] == 0) return ShapeMapStatus::None;
  const ShapeMapState& state = shapeMapState();
  return state.pixels && std::strcmp(state.sha, configSha) == 0 ? ShapeMapStatus::Ready
                                                                : ShapeMapStatus::Missing;
}

// The loaded table, or nullptr. `count` is the number of lights.
inline const ShapePixel* shapeMapPixels(uint16_t& count) {
  const ShapeMapState& state = shapeMapState();
  count = state.pixels ? state.count : 0;
  return state.pixels;
}

// Moving average of the time one shape-look frame takes to render (about the
// last 8 frames), in microseconds. Zero until a shape look has rendered.
inline void shapeRenderStatsRecord(uint32_t micros) {
  ShapeMapState& state = shapeMapState();
  if (!state.renderMicrosSeen) {
    state.renderMicros = micros;
    state.renderMicrosSeen = true;
  } else {
    state.renderMicros = (state.renderMicros * 7u + micros) / 8u;
  }
}

}  // namespace lightweaver
