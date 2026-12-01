#pragma once

#include <Arduino.h>

class WebServer;

// How long a Live stream holds the card without a frame. A busy card (a slow
// status reply, a Wi-Fi hiccup) can delay frames by a few seconds; 1.5 s let
// the lease lapse and the lights fell back to the card's own look mid-design.
// Six seconds rides through that, and a closed tab still lets go soon after.
static constexpr uint32_t LW_HTTP_STREAM_LEASE_TTL_MS = 6000;
static constexpr size_t LW_HTTP_STREAM_MAX_BODY_BYTES = 4096;
static constexpr size_t LW_HTTP_STREAM_MAX_PIXELS_PER_CHUNK = 320;

struct LightweaverHttpStreamBinding {
  String cardId;
  String bootId;
  String ownerSessionId;
  uint32_t operationGeneration = 0;
  String host;
  String origin;
  String networkIdentity;
};

void registerLightweaverHttpFrameStream(WebServer& server);
void handleLightweaverHttpFrameStream();
bool lightweaverHttpFrameStreamActive();
void stopLightweaverHttpFrameStream();
