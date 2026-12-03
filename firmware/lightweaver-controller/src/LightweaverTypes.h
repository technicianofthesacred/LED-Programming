#pragma once

#include <Arduino.h>
#include <FastLED.h>
#include <SD.h>

#include "LightweaverOutputColorConfig.h"
#include "LightweaverRecipe.h"
#include "LightweaverHardwareContract.h"
#include "LightweaverProvisioningPolicy.h"
#include "LightweaverConnectivityPolicy.h"
#include "LightweaverWifiJoinDiagnostics.h"
#include "LightweaverKaleidoscope.h"
#include "LightweaverZoneSymmetry.h"

// Pure VALIDATION bound, not an allocation size. Every pixel-scaled buffer is
// heap-allocated once at boot from the saved config's own totalPixels (see
// allocatePixelBuffers() in main.cpp), so a large bound costs no RAM. 65535 is
// the hard ceiling of `uint16_t totalPixels` / `OutputConfig.start`; going past
// it is a firmware type change, not a contract edit.
#ifndef LW_MAX_PIXELS
#define LW_MAX_PIXELS 65535
#endif

#ifndef LW_EXPERIMENTAL_MULTI_OUTPUT
#define LW_EXPERIMENTAL_MULTI_OUTPUT 0
#endif

constexpr uint8_t LW_MAX_OUTPUTS = LW_EXPERIMENTAL_MULTI_OUTPUT
    ? LW_CARD_HARDWARE_MAX_OUTPUTS
    : LW_CARD_HARDWARE_DEFAULT_OUTPUT_LIMIT;
constexpr uint8_t LW_MAX_OUTPUT_SEGMENTS = 32;
constexpr uint8_t LW_MAX_LOOKS = 32;
constexpr uint8_t LW_MAX_PATTERN_IDS = 32;
constexpr uint8_t LW_MAX_ZONES = 12;
constexpr uint8_t LW_MAX_RANGES_PER_ZONE = 6;
// Timed playlist (dwell + cross-fade auto-advance — see PlaylistConfig
// below). Mirrors LW_CARD_HARDWARE_MAX_PLAYLIST_ENTRIES; the static_assert
// below this file's other contract asserts keeps the two from drifting.
constexpr uint8_t LW_MAX_PLAYLIST_ENTRIES = 16;
constexpr uint16_t LW_PLAYLIST_MIN_DWELL_SECONDS = 1;
constexpr uint16_t LW_PLAYLIST_MAX_DWELL_SECONDS = 3600;
constexpr uint16_t LW_PLAYLIST_DEFAULT_DWELL_SECONDS = 30;
constexpr uint16_t LW_PLAYLIST_MAX_FADE_MS = 10000;
constexpr uint16_t LW_PLAYLIST_DEFAULT_FADE_MS = 1500;
// Deliberately DECOUPLED from LW_MAX_PIXELS and fixed at 1024. Three reasons,
// all of which survive the buffers going dynamic:
//   1. These two arrays live INSIDE RuntimeConfig (below), so they multiply per
//      config copy — parse-into-a-temporary, known-good, candidate. Tracking
//      LW_MAX_PIXELS would add ~256 KB per copy of permanently resident RAM.
//   2. Offsets serialize per point into the config JSON (serializeKaleidoscope-
//      Mappings, main.cpp), which is capped at LW_CARD_HARDWARE_CONFIG_CAPACITY_
//      BYTES. 1024 offsets already exceed that budget on their own, so the
//      constant can never be the binding limit — the byte budget is.
//   3. Studio pins the same number in CARD_KALEIDOSCOPE_MAX_AGGREGATE_OFFSETS
//      (lightweaver/src/lib/cardKaleidoscope.js). The two sides agree only while
//      both stay 1024.
constexpr uint16_t LW_MAX_KALEIDOSCOPE_OFFSETS = 1024;
static_assert(LW_MAX_PIXELS == LW_CARD_HARDWARE_MAX_PIXELS,
              "pixel capacity must match the generated hardware contract");
static_assert(LW_CARD_HARDWARE_DEFAULT_OUTPUT_LIMIT <= LW_CARD_HARDWARE_MAX_OUTPUTS &&
                  LW_MAX_OUTPUTS <= LW_CARD_HARDWARE_OUTPUT_GPIO_COUNT,
              "output capacity must fit the generated hardware contract");
static_assert(LW_MAX_ZONES == LW_CARD_HARDWARE_MAX_ZONES,
              "zone capacity must match the generated hardware contract");
static_assert(LW_MAX_RANGES_PER_ZONE == LW_CARD_HARDWARE_MAX_RANGES_PER_ZONE,
              "zone range capacity must match the generated hardware contract");
static_assert(LW_MAX_PLAYLIST_ENTRIES == LW_CARD_HARDWARE_MAX_PLAYLIST_ENTRIES,
              "playlist entry capacity must match the generated hardware contract");
constexpr uint8_t LW_MAX_ARTNET_UNIVERSES = 8;
constexpr size_t LW_PROJECT_FINGERPRINT_MAX_LENGTH = 64;
constexpr size_t LW_PRODUCTION_JOB_ID_MAX_LENGTH = 96;
constexpr size_t LW_PRODUCTION_JOB_DIGEST_LENGTH = 64;
constexpr size_t LW_WIRING_DIGEST_LENGTH = 64;

// Upper clamp for the FastLED power limiter ceiling (5V rail, milliamps). A
// single ESP32-S3 LED card runs off a modest PSU; 20A / 100W is a generous
// ceiling for one card. Clamping a config-supplied value here stops a bad
// (or hostile) maxMilliamps from disabling the brownout-protection limiter
// or implying a draw the wiring can't carry.
constexpr uint32_t LW_MAX_MILLIAMPS = 20000;
constexpr uint32_t LW_MIN_PRODUCTION_MILLIAMPS = 100;
constexpr uint32_t LW_DEFAULT_MAX_MILLIAMPS = 1500;
constexpr uint32_t LW_MILLIAMPS_PER_PIXEL_FULL_WHITE = 60;

constexpr uint32_t lightweaverFullWhiteMilliamps(uint16_t pixels) {
  return static_cast<uint32_t>(pixels) * LW_MILLIAMPS_PER_PIXEL_FULL_WHITE;
}

constexpr uint32_t lightweaverLimitedMilliamps(uint16_t pixels, uint32_t maxMilliamps) {
  return lightweaverFullWhiteMilliamps(pixels) < maxMilliamps
      ? lightweaverFullWhiteMilliamps(pixels)
      : maxMilliamps;
}

static_assert(lightweaverLimitedMilliamps(LW_MAX_PIXELS, LW_DEFAULT_MAX_MILLIAMPS) ==
              LW_DEFAULT_MAX_MILLIAMPS,
              "a full-capacity full-white estimate must be clamped to the default current cap");

// One Art-Net universe → contiguous pixel range mapping. A single Madrix
// patch typically streams several universes back-to-back; the card decodes
// each into the global leds[] buffer at the configured offset.
struct ArtnetUniverseConfig {
  uint16_t universe = 0;     // 0..255 (net=0, subnet=0 assumed)
  uint16_t pixelStart = 0;   // first pixel index in leds[]
  uint16_t pixelCount = 0;   // number of RGB pixels, max 170 per universe
};
constexpr uint16_t LWSEQ_HEADER_BYTES = 64;
constexpr uint8_t DEFAULT_STATUS_LED_PIN = 2;
constexpr uint16_t DEFAULT_RENDER_FPS = 30;
constexpr uint16_t BUTTON_DEBOUNCE_MS = 45;
constexpr uint32_t LW_WIRING_PROBATION_MS = 90000;

enum ErrorCode : uint8_t {
  ERROR_NONE = 0,
  ERROR_SD = 1,
  ERROR_PROFILE = 2,
  ERROR_PIXELS = 3,
  ERROR_PIN = 4,
  ERROR_SEQUENCE = 5,
  ERROR_CONFIG = 6
};

enum RuntimeSource : uint8_t {
  SOURCE_DEFAULTS = 0,
  SOURCE_NVS = 1,
  SOURCE_SD = 2
};

enum WifiTransport : uint8_t {
  WIFI_TRANSPORT_AP = 0,
  WIFI_TRANSPORT_STATION = 1
};

enum WiringCandidateState : uint8_t {
  WIRING_CANDIDATE_NONE = 0,
  WIRING_CANDIDATE_STAGED = 1,
  WIRING_CANDIDATE_BOOTING = 2,
  WIRING_CANDIDATE_AWAITING_CONFIRMATION = 3
};

struct WiringSafetyStatus {
  WiringCandidateState candidateState = WIRING_CANDIDATE_NONE;
  String activationId;
  bool hasKnownGood = false;
  bool hasCandidate = false;
  bool bootedCandidate = false;
  bool discoveryActive = false;
  uint8_t discoveryBatchIndex = 0;
  uint32_t remainingProbationMs = 0;
};

struct OutputSegmentConfig {
  String id;
  uint16_t count = 0;
  bool reversed = false;
};

struct OutputConfig {
  String id;
  String name;
  uint8_t pin = 0;
  uint16_t pixels = 0;
  uint16_t start = 0;
  OutputSegmentConfig segments[LW_MAX_OUTPUT_SEGMENTS];
  uint8_t segmentCount = 0;
  bool enabled = false;
};

struct ControlsConfig {
  int encoderA = 4;
  int encoderB = 5;
  int encoderPress = 0;
  int encoderPressAlt = 6;
  int previous = 7;
  int next = 8;
  int blackout = 9;
  int brightness = -1;
  int statusLed = DEFAULT_STATUS_LED_PIN;
  String rotateDirection = "clockwise-brighter";
  uint8_t brightnessStep = 18;
};

struct LookZoneConfig {
  String id;
  String label;
  String patternId = "aurora";
  float brightness = 1.0f;
  float speed = 1.0f;
  int16_t hueShift = 0;
  uint8_t customHue = 32;
  uint8_t customSaturation = 230;
  bool customBreathe = false;
  uint8_t breatheLowerPct = 85;
  uint8_t breatheUpperPct = 100;
  uint8_t breatheCycleSeconds = 9;
  bool customDrift = false;
  bool blackout = false;
  // Symmetry sides (LightweaverZoneSymmetry.h): index into RuntimeConfig.zones
  // this look zone copies, or LW_ZONE_NO_MIRROR; flags carry
  // LW_ZONE_FLAG_MIRROR_FLIP. Both bytes sit in the struct's existing tail
  // padding, so the 32x12 look-zone grid costs nothing extra per config copy.
  uint8_t mirrorSource = LW_ZONE_NO_MIRROR;
  uint8_t symmetryFlags = 0;
};

struct LookConfig {
  String id;
  String label;
  String mode;
  String file;
  uint32_t sequenceBytes = 0;
  String sequenceSha256;
  String preset;
  uint16_t fps = 24;
  bool loop = true;
  uint16_t fadeOutMs = 320;
  uint16_t fadeInMs = 420;
  float brightness = 0.65f;
  LookZoneConfig zones[LW_MAX_ZONES];
  uint8_t zoneCount = 0;
  bool hasZoneLooks = false;
  bool hasNativeRecipe = false;
  // Zone sets (LightweaverZoneSymmetry.h): 0 plays zones[], k plays
  // RuntimeConfig.zoneSets[k-1]. Parse clamps an unknown set to 0.
  uint8_t zoneSet = 0;
  lightweaver::NativeRecipe nativeRecipe;
};

// One entry in the timed playlist (project JSON's "playlist.entries"). Not
// persisted separately from the project — it lives inside RuntimeConfig like
// looks[]/zones[] and is parsed by applyJsonToConfig() (LightweaverStorage.cpp)
// via the Arduino-free decodePlaylistRecord() (LightweaverStorage.h), so the
// cap-at-LW_MAX_PLAYLIST_ENTRIES / drop-the-rest behavior is unit tested
// natively (see test/test_playlist) against the exact function production
// calls, not a reimplementation of it.
struct PlaylistEntryConfig {
  // Resolved exactly as POST /api/control's patternId is today: an installed
  // look id first, then a built-in compiled/preset pattern id. A patternId
  // that does not currently resolve to anything is never rejected here —
  // only skipped at PLAY time (see runtimeServicePlaylist() in main.cpp).
  String patternId;
  uint16_t dwellSeconds = LW_PLAYLIST_DEFAULT_DWELL_SECONDS;  // 1..3600
};

struct PlaylistConfig {
  bool enabled = false;
  uint16_t fadeMs = LW_PLAYLIST_DEFAULT_FADE_MS;  // 0..10000, cross-fade between entries
  PlaylistEntryConfig entries[LW_MAX_PLAYLIST_ENTRIES];
  uint8_t entryCount = 0;
};

struct WifiConfig {
  String ssid;
  String password;
  String hostname = "lightweaver";
  // Set once these exact credentials have carried the card all the way to a
  // station association. A proven network is resumed straight into Station on
  // the next boot instead of re-running the first-join handoff, which no
  // browser is present to acknowledge after an autonomous restart.
  bool proven = false;
  // 2.4GHz channel the last successful association to these credentials landed
  // on, or 0 when the card has never reached this network. The one radio means
  // the soft AP has to sit on the station's channel or the SDK drags it there
  // mid-join and deauthenticates every connected phone, so this is what lets a
  // later boot raise the hotspot on the right channel with no scan at all.
  // Always 1..14 or 0 — validated on both the read and the write.
  uint8_t channel = 0;
};

// Live network truth is intentionally separate from WifiConfig: credentials
// are durable and private, while this state is transient and safe to expose.
struct WifiRuntimeState {
  lightweaver::ConnectivityState connectivity;
  lightweaver::WifiJoinDiagnostics joinDiagnostics;
  String stationIp;
  String lastError;
  uint32_t attemptCount = 0;
  bool stationLinkPending = false;
};

// A contiguous run of pixels on the global LED buffer.
// Multiple ranges per zone let a single zone span discontinuous segments
// (e.g. two physical strips chained behind one logical "outer ring").
struct PixelRange {
  uint16_t start = 0;
  uint16_t count = 0;
};

struct KaleidoscopeMappingConfig {
  String id;
  String zoneId;
  uint16_t pixelCount = 0;
  uint16_t startLed = 0;
  uint16_t pointCount = 0;
  uint16_t pointPoolStart = 0;
  KaleidoscopeSpan spans[LW_MAX_KALEIDOSCOPE_SPANS];
  uint8_t spanCount = 0;
};

// One controllable area of LEDs. Has its own pattern + appearance state,
// so each zone can play something independent. The card-side default is
// a single zone covering all pixels named "all"; the website's design
// surface is what splits a card into multiple zones.
struct ZoneConfig {
  String id;
  String label;
  PixelRange ranges[LW_MAX_RANGES_PER_ZONE];
  uint8_t rangeCount = 0;
  // Symmetry sides (LightweaverZoneSymmetry.h), as configured by the project:
  // the zone index this zone mirrors (LW_ZONE_NO_MIRROR = plays its own
  // pattern) and LW_ZONE_FLAG_CONTINUOUS / LW_ZONE_FLAG_MIRROR_FLIP bits.
  // Declared after the one-byte rangeCount so both bytes land in the padding
  // before patternId and ZoneConfig stays 96 bytes. Looks never write these;
  // the renderer's active mirror state lives in main.cpp.
  uint8_t mirrorSource = LW_ZONE_NO_MIRROR;
  uint8_t symmetryFlags = 0;
  String patternId = "aurora";
  float brightness = 1.0f;
  float speed = 1.0f;
  int16_t hueShift = 0;
  uint8_t customHue = 32;
  uint8_t customSaturation = 230;
  bool customBreathe = false;
  uint8_t breatheLowerPct = 85;
  uint8_t breatheUpperPct = 100;
  uint8_t breatheCycleSeconds = 9;
  bool customDrift = false;
  // Drift palette bounds. Default 0..255 = full rainbow. Warm = 0..60,
  // Cool = 130..200. Custom lets the owner pick any range.
  uint8_t driftHueMin = 0;
  uint8_t driftHueMax = 255;
  bool blackout = false;
};

// One zone of an alternative arrangement (RuntimeConfig.zoneSets). Geometry
// only: id, ranges and symmetry. Appearance comes from the look that plays it.
// Mirrors are stored as an index into the SAME set, like ZoneConfig.
struct ZoneSetZone {
  String id;
  PixelRange ranges[LW_MAX_RANGES_PER_ZONE];
  uint8_t rangeCount = 0;
  uint8_t mirrorSource = LW_ZONE_NO_MIRROR;
  uint8_t symmetryFlags = 0;
};

struct ZoneSetConfig {
  ZoneSetZone zones[LW_MAX_ZONES];
  uint8_t zoneCount = 0;
};

struct RuntimeConfig {
  String mode = "factory-flash";
  RuntimeSource source = SOURCE_DEFAULTS;
  bool configValid = false;
  bool knownGoodProject = false;
  ProvisioningPhase runtimePhase = ProvisioningPhase::Factory;
  // True when the loaded project JSON carried top-level "provisional": true —
  // Find-my-strips bench scaffolding, not a project the owner chose. Stored
  // inside the config JSON itself, so direct saves, candidate promotion, and
  // boot parsing all preserve it without a separate NVS marker to drift.
  bool provisionalProject = false;
  String pieceId;
  String pieceName = "Lightweaver";
  uint32_t projectRevision = 0;
  String projectFingerprint;
  String productionJobId;
  String productionJobDigest;
  uint32_t wiringRevision = 0;
  String wiringDigest;
  String startupLookId = "aurora";
  // Position table shape patterns read (root "shapeMap": {"sha", "n"}). Empty
  // sha = the project names none. The table itself is not part of the config:
  // it is a content-addressed file in the media store (LightweaverShapeMap.h).
  String shapeMapSha;
  uint16_t shapeMapCount = 0;
  // SHA-256 of the exact validated JSON selected for this boot (SD,
  // candidate, or known-good NVS). Runtime-only; never serialized to config.
  String configDigest;
  String ledType = "WS2812B";
  String ledColorOrder = "RGB";
  float brightnessLimit = 0.65f;
  OutputColorConfig outputColor;
  // Aggregate total current ceiling (5V rail, milliamps) for FastLED's
  // automatic power limiter. Production configs must explicitly provide a
  // value; legacy/non-production configs retain this conservative fallback.
  uint32_t maxMilliamps = LW_DEFAULT_MAX_MILLIAMPS;
  // False when the loaded config carried no led.maxMilliamps and the value
  // above is the fallback. The fallback is a SILENT throttle — FastLED scales
  // brightness down to hold 1500 mA whatever the installer actually wired — so
  // the card has to be able to say "this number is mine, not yours". Surfaced
  // on /api/status and /api/firmware-info as maxMilliampsSource. It never
  // blocks a config; warn, never block, on power.
  bool maxMilliampsExplicit = false;
  OutputConfig outputs[LW_MAX_OUTPUTS];
  uint8_t outputCount = 0;
  LookConfig looks[LW_MAX_LOOKS];
  uint8_t lookCount = 0;
  PlaylistConfig playlist;
  ControlsConfig controls;
  WifiConfig wifi;
  WifiRuntimeState wifiRuntime;
  WifiTransport activeTransport = WIFI_TRANSPORT_AP;
  String activeIp;
  String activeHostname;
  ZoneConfig zones[LW_MAX_ZONES];
  uint8_t zoneCount = 0;
  // Zone sets 1..zoneSetCount (looks[].zoneSet = k plays zoneSets[k-1]).
  ZoneSetConfig zoneSets[LW_MAX_ZONE_SETS];
  uint8_t zoneSetCount = 0;
  int16_t kaleidoscopeOffsets[LW_MAX_KALEIDOSCOPE_OFFSETS] = {};
  uint16_t kaleidoscopeOrderedPoints[LW_MAX_KALEIDOSCOPE_OFFSETS] = {};
  uint16_t kaleidoscopePointPoolCount = 0;
  KaleidoscopeMappingConfig kaleidoscopeMappings[LW_MAX_KALEIDOSCOPE_MAPPINGS];
  uint8_t kaleidoscopeMappingCount = 0;
  // When true (default), control writes apply to every zone identically — the
  // card looks single-zone to the casual visitor. When false, controls target
  // a specific zone, exposing the multi-zone capability.
  bool syncZones = true;
};
