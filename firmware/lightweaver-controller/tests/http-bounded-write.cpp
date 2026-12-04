// Runs the shipped LightweaverHttpBoundedWrite.h against a model socket.
#include "LightweaverHttpBoundedWrite.h"

#include <cassert>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

struct ModelSocket {
  // Each entry is what one send() call answers: > 0 take up to that many
  // bytes, 0 would block, < 0 fail. When the script runs out, `rest` repeats.
  std::vector<int> script;
  int rest = 100000;
  uint32_t clock = 0;
  uint32_t waitedMs = 0;
  uint32_t feeds = 0;
  uint32_t sends = 0;
  size_t largestSlice = 0;
  std::string received;

  int send(const uint8_t* data, size_t len) {
    sends++;
    if (len > largestSlice) largestSlice = len;
    int answer = sends <= script.size() ? script[sends - 1] : rest;
    if (answer <= 0) return answer;
    const size_t taken = static_cast<size_t>(answer) < len ? static_cast<size_t>(answer) : len;
    received.append(reinterpret_cast<const char*>(data), taken);
    clock += 1;
    return static_cast<int>(taken);
  }
  void waitWritable(uint32_t ms) { clock += ms; waitedMs += ms; }
  uint32_t nowMs() { return clock; }
  void feed() { feeds++; }
};

static std::string body(size_t n) {
  std::string s;
  for (size_t i = 0; i < n; i++) s.push_back(static_cast<char>('a' + (i * 7) % 26));
  return s;
}

int main() {
  // A 114,847-byte reply (the 32-look, 12-zone /api/patterns) goes out whole,
  // in order, in slices no larger than one TCP segment.
  {
    ModelSocket socket;
    const std::string reply = body(114847);
    const auto result = lwBoundedWrite(socket, reinterpret_cast<const uint8_t*>(reply.data()), reply.size());
    assert(result.end == LwBoundedWriteEnd::Complete);
    assert(result.sent == reply.size());
    assert(socket.received == reply);
    assert(socket.largestSlice <= kLwHttpWriteSliceBytes);
    assert(socket.feeds >= socket.sends);
  }
  // Partial sends and would-block answers in between still deliver every
  // byte exactly once.
  {
    ModelSocket socket;
    socket.script = {100, 0, 0, 7, -0, 1500, 0, 1, 900};
    const std::string reply = body(20000);
    const auto result = lwBoundedWrite(socket, reinterpret_cast<const uint8_t*>(reply.data()), reply.size());
    assert(result.end == LwBoundedWriteEnd::Complete);
    assert(socket.received == reply);
    assert(result.wouldBlock == 4);
  }
  // A socket that never takes a byte (no lwIP buffers, the bench crash) gives
  // up after the stall bound, well inside the 8 s task watchdog, feeding the
  // watchdog on every wait.
  {
    ModelSocket socket;
    socket.rest = 0;
    const std::string reply = body(24000);
    const auto result = lwBoundedWrite(socket, reinterpret_cast<const uint8_t*>(reply.data()), reply.size());
    assert(result.end == LwBoundedWriteEnd::Stalled);
    assert(result.sent == 0);
    assert(result.elapsedMs >= kLwHttpWriteStallMs && result.elapsedMs < kLwHttpWriteStallMs + 2 * kLwHttpWriteWaitStepMs);
    assert(socket.feeds >= result.wouldBlock);
  }
  // A socket that stalls part way stops at the bound with what it took.
  {
    ModelSocket socket;
    socket.script = {1436, 1436, 1436};
    socket.rest = 0;
    const std::string reply = body(24000);
    const auto result = lwBoundedWrite(socket, reinterpret_cast<const uint8_t*>(reply.data()), reply.size());
    assert(result.end == LwBoundedWriteEnd::Stalled);
    assert(result.sent == 3 * 1436);
    assert(socket.received == reply.substr(0, 3 * 1436));
  }
  // A trickle that always moves but never finishes ends at the total bound.
  {
    ModelSocket socket;
    for (int i = 0; i < 100000; i++) { socket.script.push_back(0); socket.script.push_back(0); socket.script.push_back(1); }
    socket.rest = 1;
    const std::string reply = body(65536);
    const auto result = lwBoundedWrite(socket, reinterpret_cast<const uint8_t*>(reply.data()), reply.size());
    assert(result.end == LwBoundedWriteEnd::TimedOut);
    assert(result.elapsedMs < kLwHttpWriteTotalMs + 2 * kLwHttpWriteWaitStepMs);
  }
  // A reset connection stops at once.
  {
    ModelSocket socket;
    socket.script = {500, -1};
    const std::string reply = body(5000);
    const auto result = lwBoundedWrite(socket, reinterpret_cast<const uint8_t*>(reply.data()), reply.size());
    assert(result.end == LwBoundedWriteEnd::Failed);
    assert(result.sent == 500);
  }
  // Nothing to send sends nothing.
  {
    ModelSocket socket;
    const auto result = lwBoundedWrite(socket, nullptr, 0);
    assert(result.end == LwBoundedWriteEnd::Complete && result.sent == 0 && socket.sends == 0);
  }
  std::puts("http-bounded-write: all cases passed");
  return 0;
}
