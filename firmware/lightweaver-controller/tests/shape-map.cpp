// Runs the shipped LightweaverShapeMap.h and the position-table rules of
// LightweaverMediaStorePolicy.h on a host: the LWPOS1 header checks, record
// decoding, the physical-to-logical segment reversal (one helper shared with
// the colour-journey mapping), the status names and the render-time average.
// The Studio writer (lightweaver/src/lib/cardShapeMap.js) produces the bytes
// that shape-map.mjs feeds this program.

#include <cassert>
#include <cmath>
#include <fstream>
#include <iterator>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#include "LightweaverMediaStorePolicy.h"
#include "LightweaverShapeMap.h"

using namespace lightweaver;

namespace {

std::vector<uint8_t> table(uint16_t count, const uint16_t* xy) {
  std::vector<uint8_t> bytes(kShapeMapHeaderBytes + kShapeMapRecordBytes * count, 0);
  const uint8_t magic[6] = {0x4c, 0x57, 0x50, 0x4f, 0x53, 0x01};
  std::memcpy(bytes.data(), magic, 6);
  bytes[6] = count & 0xff;
  bytes[7] = count >> 8;
  for (uint16_t i = 0; i < count; i++) {
    uint8_t* r = bytes.data() + kShapeMapHeaderBytes + i * 4;
    r[0] = xy[i * 2] & 0xff; r[1] = xy[i * 2] >> 8;
    r[2] = xy[i * 2 + 1] & 0xff; r[3] = xy[i * 2 + 1] >> 8;
  }
  return bytes;
}

struct Segment { uint16_t count; bool reversed; };
struct Output { uint16_t start; Segment segments[4]; uint8_t segmentCount; };
struct Config { Output outputs[2]; uint8_t outputCount; };

void header() {
  const uint16_t xy[] = {0, 0, 65534, 65534, 0xFFFF, 0xFFFF};
  std::vector<uint8_t> good = table(3, xy);
  uint16_t count = 0;
  assert(shapeMapHeaderValid(good.data(), good.size(), count) && count == 3);
  assert(!shapeMapHeaderValid(good.data(), good.size() - 1, count));
  assert(!shapeMapHeaderValid(good.data(), good.size() + 4, count));
  assert(!shapeMapHeaderValid(nullptr, 36, count));
  std::vector<uint8_t> bad = good;
  bad[0] = 'X';
  assert(!shapeMapHeaderValid(bad.data(), bad.size(), count));
  bad = good; bad[5] = 2;                       // version
  assert(!shapeMapHeaderValid(bad.data(), bad.size(), count));
  bad = good; bad[8] = 1;                       // flags
  assert(!shapeMapHeaderValid(bad.data(), bad.size(), count));
  bad = good; bad[31] = 1;                      // reserved
  assert(!shapeMapHeaderValid(bad.data(), bad.size(), count));
  bad = good; bad[6] = 0; bad[7] = 0;           // zero lights
  assert(!shapeMapHeaderValid(bad.data(), kShapeMapHeaderBytes, count));
  std::vector<uint8_t> max(kShapeMapHeaderBytes + 4 * 16384, 0);
  std::memcpy(max.data(), good.data(), 6);
  max[6] = 0x00; max[7] = 0x40;                 // 16384
  assert(shapeMapHeaderValid(max.data(), max.size(), count) && count == 16384);
  assert(max.size() == kShapeMapMaxFileBytes);
  max[6] = 0x01;                                // 16385 is over the cap
  max.resize(kShapeMapHeaderBytes + 4 * 16385);
  assert(!shapeMapHeaderValid(max.data(), max.size(), count));
}

void decode() {
  const uint16_t xy[] = {0, 65535 / 2, 65534, 0, 0xFFFF, 0xFFFF, 0xFFFF, 100};
  std::vector<uint8_t> bytes = table(4, xy);
  ShapePixel out[4];
  shapeMapDecodeRecords(bytes.data() + kShapeMapHeaderBytes, 4, out);
  assert(shapePixelActive(out[0]) && out[0].x == 0.0f && std::fabs(out[0].y - 0.5f) < 1e-4f);
  assert(shapePixelActive(out[1]) && out[1].x > 0.9999f);
  assert(!shapePixelActive(out[2]));            // both 0xFFFF
  assert(shapePixelActive(out[3]));             // only one coordinate 0xFFFF: still active
}

void reversal() {
  // Output 0: 5 lights, segments [3 forward][2 reversed]. Output 1 starts at 5:
  // 4 lights, one reversed segment.
  Config config{};
  config.outputCount = 2;
  config.outputs[0] = Output{0, {{3, false}, {2, true}}, 2};
  config.outputs[1] = Output{5, {{4, true}}, 1};
  std::vector<std::pair<int, int>> runs;
  forEachReversedSegment(config, [&](uint16_t start, uint16_t count) { runs.push_back({start, count}); });
  assert(runs.size() == 2 && runs[0] == std::make_pair(3, 2) && runs[1] == std::make_pair(5, 4));

  ShapePixel px[9];
  for (int i = 0; i < 9; i++) px[i] = ShapePixel{float(i), 0, 0, 0};
  shapeMapToLogical(px, 9, config);
  const float expected[9] = {0, 1, 2, 4, 3, 8, 7, 6, 5};
  for (int i = 0; i < 9; i++) assert(px[i].x == expected[i]);
  // Reversing twice restores physical order: the mapping is its own inverse,
  // which is what lets the readback undo it.
  shapeMapToLogical(px, 9, config);
  for (int i = 0; i < 9; i++) assert(px[i].x == float(i));

  // A segment that runs past the table is ignored, never written out of range.
  shapeMapReverseRun(px, 9, 7, 5);
  for (int i = 0; i < 9; i++) assert(px[i].x == float(i));
  shapeMapReverseRun(nullptr, 9, 0, 3);

  const uint32_t key = shapeMapLayoutKey(config);
  config.outputs[0].segments[1].reversed = false;
  assert(shapeMapLayoutKey(config) != key);
  config.outputs[0].segments[1].reversed = true;
  assert(shapeMapLayoutKey(config) == key);
}

void state() {
  const char* sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  assert(shapeMapStatusFor("") == ShapeMapStatus::None);
  assert(shapeMapStatusFor(nullptr) == ShapeMapStatus::None);
  assert(shapeMapStatusFor(sha) == ShapeMapStatus::Missing);
  uint16_t count = 7;
  assert(shapeMapPixels(count) == nullptr && count == 0);
  ShapePixel* px = static_cast<ShapePixel*>(std::malloc(sizeof(ShapePixel) * 3));
  px[0] = px[1] = px[2] = ShapePixel{0.5f, 0.5f, 0, 0};
  shapeMapSwap(px, 3, sha, 42);
  assert(shapeMapStatusFor(sha) == ShapeMapStatus::Ready);
  assert(shapeMapStatusFor("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff") == ShapeMapStatus::Missing);
  assert(shapeMapPixels(count) == px && count == 3 && shapeMapState().layoutKey == 42);
  shapeMapSwap(nullptr, 0, nullptr, 0);         // frees the old table
  assert(shapeMapStatusFor(sha) == ShapeMapStatus::Missing);
  assert(!std::strcmp(shapeMapStatusName(ShapeMapStatus::Ready), "ready"));
  assert(!std::strcmp(shapeMapStatusName(ShapeMapStatus::Missing), "missing"));
  assert(!std::strcmp(shapeMapStatusName(ShapeMapStatus::None), "none"));

  assert(shapeMapState().renderMicros == 0);
  shapeRenderStatsRecord(800);
  assert(shapeMapState().renderMicros == 800);
  for (int i = 0; i < 100; i++) shapeRenderStatsRecord(400);
  assert(shapeMapState().renderMicros >= 399 && shapeMapState().renderMicros <= 401);
}

void policy() {
  const std::string hex(64, 'a');
  const std::string seq = "/sequences/" + hex + ".lwseq";
  const std::string pos = "/positions/" + hex + ".lwpos";
  assert(lwMediaKindOfPath(seq.c_str()) == LwMediaKind::Sequence);
  assert(lwMediaKindOfPath(pos.c_str()) == LwMediaKind::Positions);
  assert(lwMediaKindOfPath(nullptr) == LwMediaKind::None);
  // The suffix must match the folder, the hash must be 64 lowercase hex.
  assert(lwMediaKindOfPath(("/sequences/" + hex + ".lwpos").c_str()) == LwMediaKind::None);
  assert(lwMediaKindOfPath(("/positions/" + hex + ".lwseq").c_str()) == LwMediaKind::None);
  assert(lwMediaKindOfPath(("/positions/" + std::string(63, 'a') + ".lwpos").c_str()) == LwMediaKind::None);
  assert(lwMediaKindOfPath(("/positions/" + std::string(64, 'A') + ".lwpos").c_str()) == LwMediaKind::None);
  assert(lwMediaKindOfPath(("/positions/../" + hex + ".lwpos").c_str()) == LwMediaKind::None);
  assert(lwMediaKindOfPath(("/other/" + hex + ".lwpos").c_str()) == LwMediaKind::None);
  assert(lwMediaKindOfPath("/positions/.upload-staging.tmp") == LwMediaKind::None);
  assert(lwMediaPathInPositions(pos.c_str()) && !lwMediaPathInPositions(seq.c_str()));
  assert(lwMediaPathInSequences(seq.c_str()) && !lwMediaPathInSequences(pos.c_str()));
  assert(lwMediaPathInSequences("/sequences/.upload-staging.tmp"));
  assert(!lwMediaPathInSequences("/sequences/") && !lwMediaPathInSequences("/sequences/a/b"));

  const size_t sequenceMax = 16777216;
  assert(lwMediaBytesValid(LwMediaKind::Sequence, 64, sequenceMax));
  assert(!lwMediaBytesValid(LwMediaKind::Sequence, 63, sequenceMax));
  assert(lwMediaBytesValid(LwMediaKind::Positions, 36, sequenceMax));
  assert(!lwMediaBytesValid(LwMediaKind::Positions, 35, sequenceMax));
  assert(lwMediaBytesValid(LwMediaKind::Positions, kShapeMapMaxFileBytes, sequenceMax));
  assert(!lwMediaBytesValid(LwMediaKind::Positions, kShapeMapMaxFileBytes + 1, sequenceMax));
  assert(!lwMediaBytesValid(LwMediaKind::None, 100, sequenceMax));
  static_assert(LW_POSITIONS_MEDIA_MAX_BYTES == kShapeMapMaxFileBytes, "table size bound");
  // The biggest table is well inside the recording budget.
  assert(lwFlashMediaFootprint(kShapeMapMaxFileBytes) <= 72u * 1024u);
}

}  // namespace

// With a file argument: read a table the Studio writer produced and print what
// the card would load, "count x0 y0 x(n-1) y(n-1)" in physical order.
int readFile(const char* path) {
  std::ifstream in(path, std::ios::binary);
  std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
  uint16_t count = 0;
  if (!shapeMapHeaderValid(bytes.data(), bytes.size(), count)) { std::puts("INVALID"); return 1; }
  std::vector<ShapePixel> px(count);
  shapeMapDecodeRecords(bytes.data() + kShapeMapHeaderBytes, count, px.data());
  std::printf("%u %.4f %.4f %.4f %.4f\n", count, px[0].x, px[0].y, px[count - 1].x, px[count - 1].y);
  return 0;
}

int main(int argc, char** argv) {
  if (argc > 1) return readFile(argv[1]);
  header();
  decode();
  reversal();
  state();
  policy();
  std::puts("shape map host checks passed");
  return 0;
}
