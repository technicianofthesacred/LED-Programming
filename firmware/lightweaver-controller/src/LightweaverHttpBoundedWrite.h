#pragma once
// Bounded HTTP reply writes.
//
// Every byte the card's web server sends (headers and bodies, every endpoint)
// passes through ClientGuardedWebServer::_currentClientWrite, which calls
// lwBoundedWrite below. The framework's own WiFiClient::write gives a socket
// that stops taking bytes 10 tries of a 1 s select each, without feeding the
// task watchdog; a project-sized reply (GET /api/patterns with 12+ looks,
// about 20 KB) stalled there for longer than the 8 s watchdog and reset the
// card (bench card, firmware 1.4.0 dev, 2026-12-04).
//
// This loop instead writes slices of at most kLwHttpWriteSliceBytes, waits for
// the socket in short steps, feeds the watchdog on every step, and gives up
// (the caller closes the connection) once no byte has moved for
// kLwHttpWriteStallMs or the whole write has taken kLwHttpWriteTotalMs. It
// never changes the bytes that are sent, only how they are handed to the
// socket.
//
// The socket operations are a template parameter so the host test
// (tests/http-bounded-write.mjs) can drive the loop with a fake socket.

#include <stddef.h>
#include <stdint.h>

constexpr size_t kLwHttpWriteSliceBytes = 1436;
constexpr uint32_t kLwHttpWriteWaitStepMs = 20;
constexpr uint32_t kLwHttpWriteStallMs = 3000;
constexpr uint32_t kLwHttpWriteTotalMs = 6000;
static_assert(kLwHttpWriteStallMs < 8000 && kLwHttpWriteTotalMs < 8000,
              "a write must give up well inside the 8 s task watchdog");

enum class LwBoundedWriteEnd : uint8_t { Complete, Stalled, TimedOut, Failed };

struct LwBoundedWriteResult {
  size_t sent = 0;
  LwBoundedWriteEnd end = LwBoundedWriteEnd::Complete;
  uint32_t elapsedMs = 0;
  uint32_t longestWaitMs = 0;
  uint32_t wouldBlock = 0;
};

// Socket must provide:
//   int send(const uint8_t* data, size_t len)  > 0 bytes taken, 0 would block, < 0 failed
//   void waitWritable(uint32_t ms)             block at most ms for room to write
//   uint32_t nowMs()
//   void feed()                                feed the task watchdog
template <typename Socket>
LwBoundedWriteResult lwBoundedWrite(Socket& socket, const uint8_t* data, size_t len) {
  LwBoundedWriteResult result;
  const uint32_t started = socket.nowMs();
  uint32_t lastProgress = started;
  while (result.sent < len) {
    socket.feed();
    const uint32_t now = socket.nowMs();
    if (now - lastProgress >= kLwHttpWriteStallMs) { result.end = LwBoundedWriteEnd::Stalled; break; }
    if (now - started >= kLwHttpWriteTotalMs) { result.end = LwBoundedWriteEnd::TimedOut; break; }
    size_t slice = len - result.sent;
    if (slice > kLwHttpWriteSliceBytes) slice = kLwHttpWriteSliceBytes;
    const int taken = socket.send(data + result.sent, slice);
    if (taken < 0) { result.end = LwBoundedWriteEnd::Failed; break; }
    if (taken > 0) {
      const uint32_t waited = socket.nowMs() - lastProgress;
      if (waited > result.longestWaitMs) result.longestWaitMs = waited;
      result.sent += static_cast<size_t>(taken) > slice ? slice : static_cast<size_t>(taken);
      lastProgress = socket.nowMs();
      continue;
    }
    result.wouldBlock++;
    socket.waitWritable(kLwHttpWriteWaitStepMs);
  }
  socket.feed();
  result.elapsedMs = socket.nowMs() - started;
  return result;
}
