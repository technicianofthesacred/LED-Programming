#pragma once
// JSON documents that grow with the project live in PSRAM.
//
// ArduinoJson builds a document from many small blocks. On this card every
// malloc of 4,096 bytes or less comes from internal RAM, which Wi-Fi and lwIP
// also need for packet buffers. A 32-look project's /api/patterns document
// drained internal RAM to 240 bytes free (largest block 12 bytes) while the
// reply was being sent, so the socket could take no more bytes and the loop
// task blocked until the task watchdog reset the card (bench card, firmware
// 1.4.0 dev, 2026-12-04).
//
// Any JsonDocument whose size depends on the project (looks, zones, outputs,
// playlist, the stored config, wiring candidates, the project repository)
// is declared as   JsonDocument doc(lwPsramJsonAllocator());
// tests/project-json-psram.mjs pins the list of functions that must do so.
// If PSRAM is missing or full the allocator falls back to the normal heap, so
// behaviour is unchanged on a card without PSRAM.

#include <ArduinoJson.h>
#include <stdlib.h>
#if defined(ESP_PLATFORM)
#include <esp_heap_caps.h>
#endif

class LwPsramJsonAllocator final : public ArduinoJson::Allocator {
 public:
  void* allocate(size_t size) override {
#if defined(ESP_PLATFORM)
    void* block = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (block) return block;
#endif
    return malloc(size);
  }
  void deallocate(void* block) override { free(block); }
  void* reallocate(void* block, size_t size) override {
#if defined(ESP_PLATFORM)
    void* moved = heap_caps_realloc(block, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (moved) return moved;
#endif
    return realloc(block, size);
  }
};

inline ArduinoJson::Allocator* lwPsramJsonAllocator() {
  static LwPsramJsonAllocator allocator;
  return &allocator;
}
