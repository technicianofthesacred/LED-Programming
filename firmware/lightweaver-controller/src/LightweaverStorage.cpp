#include "LightweaverPsramJson.h"
#include "LightweaverStorage.h"
#include "LightweaverMic.h"
#include "LightweaverSoundLevels.h"
#include "LightweaverHardwareCapabilities.h"
#include "LightweaverColorJourney.h"
#include "LightweaverWifiCredentialPolicy.h"
#include "LightweaverRuntimeApi.h"
#include "LightweaverFirmwareUpdate.h"
#include "LightweaverOutputColorParser.h"
#include "LightweaverProjectRepository.h"
#include "LightweaverCrashRecorder.h"
#include "LightweaverMedia.h"
#include "LightweaverMediaStorePolicy.h"
#include "LightweaverShapeMap.h"
#include "LightweaverShapeMapStore.h"
#include "LightweaverOwnerCapability.h"
#include "LightweaverExactWritePolicy.h"
#include "LightweaverRecipe.h"
#include "LightweaverLookModePolicy.h"
#include "LightweaverWifiChannelPolicy.h"
#include "LightweaverCardNamePolicy.h"
#include "LightweaverProjectStore.h"
#include "LightweaverConfigFileStore.h"
#include "LightweaverHardwareContract.h"
#include <FS.h>
#include <cstring>
#include <new>
#include <esp_system.h>
#include <mbedtls/sha256.h>
#include <nvs.h>

// Non-PlatformIO compile fallback only; PlatformIO injects canonical VERSION.
#ifndef LW_FIRMWARE_VERSION
#define LW_FIRMWARE_VERSION "1.0.0"
#endif
#ifndef LW_BUILD_ID
#define LW_BUILD_ID "dev"
#endif
// The comparable build identity an owner reads off the card. 0 means an
// unofficial bench build; CI injects the commit count of LW_BUILD_ID.
#ifndef LW_BUILD_NUMBER
#define LW_BUILD_NUMBER 0
#endif
#ifndef LW_CONFIG_SCHEMA_VERSION
#define LW_CONFIG_SCHEMA_VERSION 1
#endif
#ifndef LW_CAPABILITIES_VERSION
#define LW_CAPABILITIES_VERSION 1
#endif

namespace {
constexpr const char* NVS_NAMESPACE = "lightweaver";
constexpr const char* NVS_LEGACY_CONFIG_KEY = "config";
constexpr const char* NVS_KNOWN_GOOD_CONFIG_KEY = "knownGoodConfig";
constexpr const char* NVS_CANDIDATE_CONFIG_KEY = "candidateConfig";
constexpr const char* NVS_CANDIDATE_STATE_KEY = "candidateState";
constexpr const char* NVS_CANDIDATE_ID_KEY = "candidateId";
constexpr const char* NVS_CONFIRMED_ID_KEY = "confirmedId";
constexpr const char* NVS_PREVIOUS_KNOWN_GOOD_KEY = "previousKnown";
constexpr const char* NVS_PROMOTION_ARMED_KEY = "promotionArmed";
constexpr const char* NVS_NO_PREVIOUS_KNOWN_GOOD = "__lightweaver_none__";
constexpr const char* NVS_DISCOVERY_ACTIVE_KEY = "discoveryActive";
constexpr const char* NVS_DISCOVERY_BATCH_KEY = "discoveryBatch";
constexpr const char* NVS_RECOVERY_PENDING_KEY = "recoveryPending";
constexpr const char* NVS_WIFI_KEY = "wifi";
// The credentials a USB Wi-Fi change replaced, kept only until the new ones are
// proven (see stashPreviousWifiCredentials). main.cpp's runtimeResetWifi removes
// it with the same literal "wifiPrev".
constexpr const char* NVS_WIFI_PREVIOUS_KEY = "wifiPrev";
// The card's own name, separate from the project's piece name. Survives project
// saves, clears and firmware updates; only a factory reset (prefs.clear())
// removes it. clearRuntimeProjectStorage never names it.
constexpr const char* NVS_CARD_NAME_KEY = "cardName";
// Written by runtimeRename() in main.cpp with the same literal "pieceName" —
// keep the two spellings in sync.
constexpr const char* NVS_PIECE_NAME_KEY = "pieceName";
constexpr const char* NVS_SD_AUTORUN_SUPPRESSED_KEY = "sdAutorunOff";
// Live per-zone tweak resume record (see LiveLookRecord in LightweaverStorage.h).
// Its own key, deliberately separate from every project-config key above —
// a live tweak must never touch the fingerprinted project JSON or its budget.
constexpr const char* NVS_LIVE_LOOK_KEY = "liveLook";
constexpr size_t NVS_STRING_LIMIT = 3968;
// The canonical project is a blob (see LightweaverProjectStore.h for why a
// string cannot be relied on). NVS_KNOWN_GOOD_CONFIG_KEY is the string an
// older firmware left; it is read until the first save replaces it.
constexpr const char* NVS_KNOWN_GOOD_BLOB_KEY = "kgConfigBlob";
// The staged wiring candidate is a blob for the same reason as the project:
// a string must fit whole in one NVS page, and beside a saved project there
// may be no page with room for it ("candidate storage failed", real card
// lw-b0fe81f61b44, 2026-11-22). NVS_CANDIDATE_CONFIG_KEY is the string an
// older firmware left; it is read until the next staging replaces it.
constexpr const char* NVS_CANDIDATE_BLOB_KEY = "cdConfigBlob";
// Slot swap (2026-11-23). The project lives in one of two blob slots:
// slot 0 = kgConfigBlob (older firmware's known-good blob), slot 1 =
// cdConfigBlob. kgSlot names the live one, cdSlot the slot holding a staged
// candidate, prevSlot the live slot before a promotion (255 = none). A
// promotion is one byte (kgSlot = cdSlot), so confirming a wiring change never
// needs room for another project copy. Before this, confirming copied the
// project into a journal and over the live slot, and on the real card
// (lw-b0fe81f61b44, 2026-11-22) it answered "candidate confirmation failed".
// After a promotion kgSlot == cdSlot, so readKnownGood() == readCandidate()
// and every existing "promoted" test below keeps its meaning.
constexpr const char* NVS_KG_SLOT_KEY = "kgSlot";
constexpr const char* NVS_CD_SLOT_KEY = "cdSlot";
constexpr const char* NVS_PREV_SLOT_KEY = "prevSlot";
constexpr uint8_t NO_SLOT = 255;

const char* slotBlobKey(uint8_t slot) { return slot == 1 ? NVS_CANDIDATE_BLOB_KEY : NVS_KNOWN_GOOD_BLOB_KEY; }
// Older data: slot 0 falls back to the known-good string, slot 1 to the
// candidate string, exactly as each key was read before.
const char* slotStringKey(uint8_t slot) { return slot == 1 ? NVS_CANDIDATE_CONFIG_KEY : NVS_KNOWN_GOOD_CONFIG_KEY; }
uint8_t readSlot(Preferences& prefs, const char* key, uint8_t fallback) {
  if (!prefs.isKey(key)) return fallback;
  uint8_t v = prefs.getUChar(key, fallback);
  return v <= 1 || v == NO_SLOT ? v : fallback;
}
uint8_t liveSlot(Preferences& prefs) { return readSlot(prefs, NVS_KG_SLOT_KEY, 0) == 1 ? 1 : 0; }
uint8_t otherSlot(uint8_t slot) { return slot == 1 ? 0 : 1; }
uint8_t candidateSlot(Preferences& prefs) {
  uint8_t slot = readSlot(prefs, NVS_CD_SLOT_KEY, NO_SLOT);
  if (slot != NO_SLOT) return slot;
  // Older firmware wrote the candidate string with no pointer.
  return prefs.isKey(NVS_CANDIDATE_CONFIG_KEY) ? 1 : NO_SLOT;
}

// Config file store (firmware 1.4.0). Each slot's project bytes live in
// /lw-config/slotN.json when the built-in filesystem is mounted, and in the
// NVS blob above otherwise (and until the first save on a card updated from
// older firmware). LightweaverConfigFileStore.h holds the read, write and
// power-cut rules; this file only picks the slot. Every slot read, write and
// removal goes through the five calls below, so the write order (file
// committed, then NVS copy removed) holds for saves, staging, promotion and
// rollback alike. Nothing here formats: lightweaverConfigFilesystem() mounts
// without formatting, and returns nullptr while there is nothing mounted.
//
// Probation: a firmware-probation boot reads slots exactly as it reads NVS
// (loadRuntimeConfig skips migration, repair and cleanup then), so the file
// store adds no write on a boot that may still roll back.
fs::FS* configFs() { return lightweaverConfigFilesystem(); }
lightweaver::ConfigStoreMode currentConfigStoreMode(Preferences& prefs) {
  return lightweaver::configStoreMode(configFs(), prefs);
}

// Whether each slot has a file, remembered between calls. The wiring safety
// status asks "is there a project" from the render loop (the blank-card beacon
// every 100 ms, and every local transition check), and a filesystem lookup
// there costs frame time. A slot file changes only through writeSlotJson,
// removeSlotJson and forgetSlotFileStates below, so the answer is exact; it is
// also dropped whenever the filesystem handle changes (mounted later, or lost).
enum : int8_t { SLOT_FILE_UNKNOWN = -1, SLOT_FILE_ABSENT = 0, SLOT_FILE_EMPTY = 1, SLOT_FILE_PRESENT = 2 };
fs::FS* slotFileStateFs = nullptr;
int8_t slotFileState[2] = {SLOT_FILE_UNKNOWN, SLOT_FILE_UNKNOWN};
void forgetSlotFileStates() {
  slotFileState[0] = SLOT_FILE_UNKNOWN;
  slotFileState[1] = SLOT_FILE_UNKNOWN;
}
int8_t slotFileStateFor(fs::FS* files, uint8_t slot) {
  const uint8_t index = slot == 1 ? 1 : 0;
  if (files != slotFileStateFs) {
    slotFileStateFs = files;
    forgetSlotFileStates();
  }
  if (slotFileState[index] == SLOT_FILE_UNKNOWN) {
    if (!lightweaver::configSlotFileExists(*files, index)) {
      slotFileState[index] = SLOT_FILE_ABSENT;
    } else {
      File file = files->open(lightweaver::configSlotPath(index), "r");
      slotFileState[index] = file && file.size() > 0 ? SLOT_FILE_PRESENT : SLOT_FILE_EMPTY;
      if (file) file.close();
    }
  }
  return slotFileState[index];
}

String readSlotJson(Preferences& prefs, uint8_t slot) {
  return lightweaver::readSlotProject(configFs(), prefs, slot, slotBlobKey(slot), slotStringKey(slot));
}
size_t writeSlotJson(Preferences& prefs, uint8_t slot, const String& json) {
  forgetSlotFileStates();
  const size_t written =
      lightweaver::writeSlotProject(configFs(), prefs, slot, slotBlobKey(slot), slotStringKey(slot), json);
  forgetSlotFileStates();
  return written;
}
bool slotJsonStored(Preferences& prefs, uint8_t slot) {
  fs::FS* files = configFs();
  if (files) {
    return lightweaver::slotProjectStoredKnowingFile(
        slotFileStateFor(files, slot) != SLOT_FILE_ABSENT, prefs, slotBlobKey(slot), slotStringKey(slot));
  }
  return lightweaver::slotProjectStored(configFs(), prefs, slot, slotBlobKey(slot), slotStringKey(slot));
}
bool slotJsonNonEmpty(Preferences& prefs, uint8_t slot) {
  fs::FS* files = configFs();
  if (files) {
    const int8_t state = slotFileStateFor(files, slot);
    // A slot with a file is that file (it shadows any NVS copy); a slot with
    // none is still read from NVS, the migration path.
    if (state != SLOT_FILE_ABSENT) return state == SLOT_FILE_PRESENT;
    return lightweaver::slotProjectNonEmptyWithoutFile(prefs, slotBlobKey(slot), slotStringKey(slot));
  }
  return lightweaver::slotProjectNonEmpty(configFs(), prefs, slot, slotBlobKey(slot), slotStringKey(slot));
}
bool removeSlotJson(Preferences& prefs, uint8_t slot) {
  forgetSlotFileStates();
  const bool removed =
      lightweaver::removeSlotProject(configFs(), prefs, slot, slotBlobKey(slot), slotStringKey(slot));
  forgetSlotFileStates();
  return removed;
}

String readKnownGood(Preferences& prefs) {
  return readSlotJson(prefs, liveSlot(prefs));
}
size_t writeKnownGood(Preferences& prefs, const String& json) {
  return writeSlotJson(prefs, liveSlot(prefs), json);
}
bool hasKnownGood(Preferences& prefs) {
  return slotJsonStored(prefs, liveSlot(prefs));
}
bool removeKnownGood(Preferences& prefs) {
  return removeSlotJson(prefs, liveSlot(prefs));
}
String readCandidate(Preferences& prefs) {
  uint8_t slot = candidateSlot(prefs);
  if (slot == NO_SLOT) return String("");
  return readSlotJson(prefs, slot);
}
// Stage into the slot the live project is not in; name it only once written.
size_t writeCandidate(Preferences& prefs, const String& json) {
  uint8_t slot = otherSlot(liveSlot(prefs));
  if (prefs.isKey(NVS_CD_SLOT_KEY)) prefs.remove(NVS_CD_SLOT_KEY);
  size_t written = writeSlotJson(prefs, slot, json);
  if (written != json.length()) return 0;
  return prefs.putUChar(NVS_CD_SLOT_KEY, slot) > 0 ? written : 0;
}
// Drop the candidate. Before a promotion that erases the staged slot; after it
// (cdSlot == kgSlot) the slot to erase is the old project, the other one.
bool removeCandidate(Preferences& prefs) {
  uint8_t live = liveSlot(prefs);
  uint8_t slot = candidateSlot(prefs);
  bool ok = true;
  uint8_t erase = slot == NO_SLOT ? otherSlot(live) : (slot == live ? otherSlot(live) : slot);
  if (!removeSlotJson(prefs, erase)) ok = false;
  if (prefs.isKey(NVS_CD_SLOT_KEY) && !prefs.remove(NVS_CD_SLOT_KEY)) ok = false;
  return ok;
}
bool hasCandidateConfig(Preferences& prefs) {
  uint8_t slot = candidateSlot(prefs);
  return slot != NO_SLOT && slotJsonStored(prefs, slot);
}
// The journal is the live slot before a promotion, not a copy of it.
bool hasPrevious(Preferences& prefs) { return prefs.isKey(NVS_PREV_SLOT_KEY); }
bool writePreviousSlot(Preferences& prefs, uint8_t slot) { return prefs.putUChar(NVS_PREV_SLOT_KEY, slot) > 0; }
bool removePrevious(Preferences& prefs) {
  return !prefs.isKey(NVS_PREV_SLOT_KEY) || prefs.remove(NVS_PREV_SLOT_KEY);
}
bool isKnownGoodKey(const char* key) {
  return strcmp(key, NVS_KNOWN_GOOD_CONFIG_KEY) == 0;
}
bool isCandidateKey(const char* key) {
  return strcmp(key, NVS_CANDIDATE_CONFIG_KEY) == 0;
}
// Entries in the NVS partition not holding live data, or 0 when unreadable.
size_t nvsFreeEntries() {
  nvs_stats_t stats;
  return nvs_get_stats(nullptr, &stats) == ESP_OK ? stats.free_entries : 0;
}
// NVS room kept back for the small records every transaction writes (slot
// pointers, candidate state and ids, the Wi-Fi record and its kept previous
// copy) once the project itself no longer needs NVS room.
constexpr size_t NVS_SMALL_RECORD_RESERVE_BYTES = 1024;
// Saved looks and the playlist share the partition with the project. Neither
// may grow into the room a full-size project needs to replace the current one.
// When the project is saved as a file (the file store is mounted, so the next
// save goes there even if the current project is still an NVS blob), it needs
// no NVS room and only the small-record reserve is held back.
bool clientRecordLeavesProjectRoom(Preferences& prefs, const char* key, size_t newBytes) {
  const bool hadOld = prefs.isKey(key);
  const size_t oldBytes = hadOld ? prefs.getString(key, "").length() : 0;
  const size_t reserve =
      currentConfigStoreMode(prefs) == lightweaver::ConfigStoreMode::File
          ? NVS_SMALL_RECORD_RESERVE_BYTES
          : NVS_STRING_LIMIT;
  return lightweaver::recordLeavesProjectRoom(
      nvsFreeEntries(), oldBytes, hadOld, newBytes, reserve);
}

// LW_PLAYLIST_RECORD_MAX_ENTRIES (LightweaverStorage.h, Arduino-free) and
// LW_MAX_PLAYLIST_ENTRIES (LightweaverTypes.h, pulled in transitively via
// this file's non-native #include of LightweaverStorage.h) must never drift
// — the native test (test/test_playlist) exercises the former; production
// parsing below populates RuntimeConfig.playlist, sized by the latter.
static_assert(LW_PLAYLIST_RECORD_MAX_ENTRIES == LW_MAX_PLAYLIST_ENTRIES,
              "playlist record capacity must match the runtime config capacity");

uint16_t clampPixels(int value) {
  if (value < 1) return 1;
  if (value > LW_MAX_PIXELS) return LW_MAX_PIXELS;
  return static_cast<uint16_t>(value);
}

uint16_t clampOutputPixelsForRemaining(int value, uint16_t used) {
  if (value < 1 || used >= LW_MAX_PIXELS) return 0;
  uint16_t pixels = clampPixels(value);
  uint16_t remaining = LW_MAX_PIXELS - used;
  if (pixels > remaining) return remaining;
  return pixels;
}

uint16_t clampRangeStart(int value, uint16_t totalPixels) {
  if (value < 0 || totalPixels == 0) return 0;
  if (value >= totalPixels) return totalPixels;
  return static_cast<uint16_t>(value);
}

uint16_t clampRangeCount(int value, uint16_t start, uint16_t totalPixels) {
  if (value <= 0 || start >= totalPixels) return 0;
  uint16_t count = static_cast<uint16_t>(value > LW_MAX_PIXELS ? LW_MAX_PIXELS : value);
  uint16_t remaining = totalPixels - start;
  if (count > remaining) return remaining;
  return count;
}

float clampUnit(float value) {
  if (value < 0.0f) return 0.0f;
  if (value > 1.0f) return 1.0f;
  return value;
}

float clampSpeed(float value) {
  if (value < 0.05f) return 0.05f;
  if (value > 3.0f) return 3.0f;
  return value;
}

int16_t clampHueShift(int value) {
  if (value < -128) return -128;
  if (value > 128) return 128;
  return static_cast<int16_t>(value);
}

uint8_t clampByte(int value, uint8_t fallback) {
  if (value < 0) return 0;
  if (value > 255) return 255;
  return static_cast<uint8_t>(value);
}

uint32_t clampMilliamps(long value) {
  if (value < 0) return 0;
  if (value == 0) return LW_DEFAULT_MAX_MILLIAMPS;
  if (value > static_cast<long>(LW_MAX_MILLIAMPS)) return LW_MAX_MILLIAMPS;
  return static_cast<uint32_t>(value);
}

void resetOutputColor(OutputColorConfig& outputColor) {
  outputColor = OutputColorConfig{};
}

void resetOutput(OutputConfig& output) {
  output.id = "";
  output.name = "";
  output.pin = 0;
  output.pixels = 0;
  output.start = 0;
  output.segmentCount = 0;
  for (uint8_t i = 0; i < LW_MAX_OUTPUT_SEGMENTS; i++) output.segments[i] = OutputSegmentConfig();
  output.enabled = false;
}

void resetControls(ControlsConfig& controls) {
  controls.encoderA = 4;
  controls.encoderB = 5;
  controls.encoderPress = 0;
  controls.encoderPressAlt = 6;
  controls.previous = 7;
  controls.next = 8;
  controls.blackout = 9;
  controls.brightness = -1;
  controls.statusLed = DEFAULT_STATUS_LED_PIN;
  controls.rotateDirection = "clockwise-brighter";
  controls.brightnessStep = 18;
}

void resetLookZone(LookZoneConfig& zone) {
  zone.id = "";
  zone.label = "";
  zone.patternId = "aurora";
  zone.brightness = 1.0f;
  zone.speed = 1.0f;
  zone.hueShift = 0;
  zone.customHue = 32;
  zone.customSaturation = 230;
  zone.customBreathe = false;
  zone.breatheLowerPct = 85;
  zone.breatheUpperPct = 100;
  zone.breatheCycleSeconds = 9;
  zone.customDrift = false;
  zone.blackout = false;
  zone.mirrorSource = LW_ZONE_NO_MIRROR;
  zone.symmetryFlags = 0;
}

void resetLook(LookConfig& look) {
  look.id = "";
  look.label = "";
  look.mode = "";
  look.file = "";
  look.sequenceBytes = 0;
  look.sequenceSha256 = "";
  look.preset = "";
  look.fps = 24;
  look.loop = true;
  look.fadeOutMs = 320;
  look.fadeInMs = 420;
  look.brightness = 0.65f;
  for (uint8_t i = 0; i < LW_MAX_ZONES; i++) resetLookZone(look.zones[i]);
  look.zoneCount = 0;
  look.hasZoneLooks = false;
  look.hasNativeRecipe = false;
  look.nativeRecipe = lightweaver::NativeRecipe{};
}

void synchronizeNativeRecipes(const RuntimeConfig& config) {
  // Shape looks read the position table the config names; have the loader
  // look for it (it runs from loop(), once the media store is up).
  lightweaverShapeMapConfigChanged();
  lightweaver::clearNativeRecipes();
  for (uint8_t index = 0; index < config.lookCount; index++) {
    const LookConfig& look = config.looks[index];
    if (!look.hasNativeRecipe) continue;
    lightweaver::registerNativeRecipe(look.id.c_str(), look.nativeRecipe);
    if (look.preset.length() && look.preset != look.id) {
      lightweaver::registerNativeRecipe(look.preset.c_str(), look.nativeRecipe);
    }
  }
}

// Journey phase data arrives in physical output order. The renderer writes the
// logical framebuffer, which copyLogicalToPhysicalLeds() later reverses per
// configured segment. Reverse those same phase spans once at config load so a
// logical pixel samples the phase of its eventual physical destination.
// v2/v3 affine spans stay in physical order; the renderer translates each index.
void mapColorJourneyPhasesToLogical(const RuntimeConfig& config,
                                    lightweaver::NativeRecipe& recipe) {
  if (recipe.kind != lightweaver::NativeRecipeKind::ColorJourney) return;
  lightweaver::forEachReversedSegment(config, [&](uint16_t start, uint16_t count) {
    lightweaver::reverseColorJourneyPhaseSpan(recipe, start, count);
  });
}

void resetWifi(WifiConfig& wifi) {
  wifi.ssid = "";
  wifi.password = "";
  // The remembered channel belongs to the network being cleared, so it would be
  // a lie about whatever network is configured next.
  wifi.channel = 0;
  char hostname[20] = {};
  snprintf(hostname, sizeof(hostname), "lightweaver-%04llx",
           static_cast<unsigned long long>(ESP.getEfuseMac() & 0xFFFFULL));
  wifi.hostname = hostname;
}

void resetZone(ZoneConfig& zone) {
  zone.id = "";
  zone.label = "";
  for (uint8_t i = 0; i < LW_MAX_RANGES_PER_ZONE; i++) {
    zone.ranges[i].start = 0;
    zone.ranges[i].count = 0;
  }
  zone.rangeCount = 0;
  zone.mirrorSource = LW_ZONE_NO_MIRROR;
  zone.symmetryFlags = 0;
  zone.patternId = "aurora";
  zone.brightness = 1.0f;
  zone.speed = 1.0f;
  zone.hueShift = 0;
  zone.customHue = 32;
  zone.customSaturation = 230;
  zone.customBreathe = false;
  zone.breatheLowerPct = 85;
  zone.breatheUpperPct = 100;
  zone.breatheCycleSeconds = 9;
  zone.customDrift = false;
  zone.driftHueMin = 0;
  zone.driftHueMax = 255;
  zone.blackout = false;
}

void resetKaleidoscopeMapping(KaleidoscopeMappingConfig& mapping) {
  mapping.id = "";
  mapping.zoneId = "";
  mapping.pixelCount = 0;
  mapping.startLed = 0;
  mapping.pointCount = 0;
  mapping.pointPoolStart = 0;
  mapping.spanCount = 0;
  for (uint8_t index = 0; index < LW_MAX_KALEIDOSCOPE_SPANS; index++) {
    mapping.spans[index] = KaleidoscopeSpan{};
  }
}

void resetConfig(RuntimeConfig& config) {
  config.mode = "factory-flash";
  config.source = SOURCE_DEFAULTS;
  config.configValid = false;
  config.knownGoodProject = false;
  config.runtimePhase = ProvisioningPhase::Factory;
  config.provisionalProject = false;
  config.pieceId = "";
  config.pieceName = "Lightweaver";
  config.projectRevision = 0;
  config.projectFingerprint = "";
  config.productionJobId = "";
  config.productionJobDigest = "";
  config.wiringRevision = 0;
  config.wiringDigest = "";
  config.startupLookId = "";
  config.shapeMapSha = "";
  config.shapeMapCount = 0;
  config.configDigest = "";
  config.ledType = "WS2812B";
  config.ledColorOrder = "";
  config.brightnessLimit = 0.0f;
  resetOutputColor(config.outputColor);
  config.maxMilliamps = LW_DEFAULT_MAX_MILLIAMPS;
  config.maxMilliampsExplicit = false;
  for (uint8_t i = 0; i < LW_MAX_OUTPUTS; i++) resetOutput(config.outputs[i]);
  config.outputCount = 0;
  for (uint8_t i = 0; i < LW_MAX_LOOKS; i++) resetLook(config.looks[i]);
  config.lookCount = 0;
  config.playlist = PlaylistConfig();
  resetControls(config.controls);
  resetWifi(config.wifi);
  config.wifiRuntime = WifiRuntimeState{};
  config.activeTransport = WIFI_TRANSPORT_AP;
  config.activeIp = "";
  config.activeHostname = "";
  for (uint8_t i = 0; i < LW_MAX_ZONES; i++) resetZone(config.zones[i]);
  config.zoneCount = 0;
  for (uint8_t set = 0; set < LW_MAX_ZONE_SETS; set++) {
    for (uint8_t i = 0; i < LW_MAX_ZONES; i++) {
      ZoneSetZone& zone = config.zoneSets[set].zones[i];
      zone.id = "";
      zone.rangeCount = 0;
      zone.mirrorSource = LW_ZONE_NO_MIRROR;
      zone.symmetryFlags = 0;
    }
    config.zoneSets[set].zoneCount = 0;
  }
  config.zoneSetCount = 0;
  for (uint16_t i = 0; i < LW_MAX_KALEIDOSCOPE_OFFSETS; i++) {
    config.kaleidoscopeOffsets[i] = 0;
    config.kaleidoscopeOrderedPoints[i] = 0;
  }
  config.kaleidoscopePointPoolCount = 0;
  for (uint8_t i = 0; i < LW_MAX_KALEIDOSCOPE_MAPPINGS; i++) {
    resetKaleidoscopeMapping(config.kaleidoscopeMappings[i]);
  }
  config.kaleidoscopeMappingCount = 0;
  config.syncZones = true;
}

// ---- Symmetry sides: zones[].continuous / mirrorOf / mirrorFlip ----
// See LightweaverZoneSymmetry.h. mirrorOf arrives as a zone id and is stored
// as that zone's index in config.zones, so both helpers below run only after
// the live zones have been parsed.

static uint8_t findParsedZoneIndex(const RuntimeConfig& config, const char* id) {
  if (!id || !id[0]) return LW_ZONE_UNKNOWN_MIRROR;
  for (uint8_t index = 0; index < config.zoneCount; index++) {
    if (config.zones[index].id == id) return index;
  }
  return LW_ZONE_UNKNOWN_MIRROR;
}

static uint8_t findLookZoneEntry(const LookConfig& look, const char* id) {
  if (!id || !id[0]) return LW_ZONE_UNKNOWN_MIRROR;
  for (uint8_t index = 0; index < look.zoneCount; index++) {
    if (look.zones[index].id == id) return index;
  }
  return LW_ZONE_UNKNOWN_MIRROR;
}

static JsonArray configLooksJson(JsonDocument& doc) {
  JsonArray looks = doc["looks"].as<JsonArray>();
  if (looks.isNull()) looks = doc["patterns"].as<JsonArray>();
  return looks;
}

// ---- Zone sets: zoneSets[][] / looks[].zoneSet ----
// See LightweaverZoneSymmetry.h. A set zone is geometry only; its mirrorOf is
// resolved to an index inside the same set.

static uint8_t findSetZoneIndex(const ZoneSetConfig& set, const char* id) {
  if (!id || !id[0]) return LW_ZONE_UNKNOWN_MIRROR;
  for (uint8_t index = 0; index < set.zoneCount; index++) {
    if (set.zones[index].id == id) return index;
  }
  return LW_ZONE_UNKNOWN_MIRROR;
}

// Reads a set zone's flat "r" array through the shared strict decoder.
static LwFlatRangesError decodeSetZoneRanges(JsonVariantConst value, uint32_t totalPixels,
                                             ZoneSetZone& zone) {
  zone.rangeCount = 0;
  if (!value.is<JsonArrayConst>()) return LwFlatRangesError::Empty;
  JsonArrayConst array = value.as<JsonArrayConst>();
  const size_t size = array.size();
  if (size > 2U * LW_ZONE_SET_MAX_RANGE_PAIRS) return LwFlatRangesError::TooMany;
  int64_t values[2 * LW_ZONE_SET_MAX_RANGE_PAIRS] = {};
  size_t index = 0;
  for (JsonVariantConst element : array) {
    if (!element.is<int32_t>()) return LwFlatRangesError::NotInteger;
    values[index++] = element.as<int32_t>();
  }
  uint8_t count = 0;
  const LwFlatRangesError error = lwDecodeFlatRanges(
      values, static_cast<uint32_t>(size), totalPixels, zone.ranges,
      LW_MAX_RANGES_PER_ZONE, count);
  zone.rangeCount = count;
  return error;
}

// Lenient parse of zoneSets[]. Whatever strict validation would reject is
// dropped here (a zone whose ranges do not decode, sets past the limit), so a
// config that reaches the renderer only ever holds geometry that decoded.
static void parseZoneSets(JsonDocument& doc, RuntimeConfig& config, uint32_t totalPixels) {
  config.zoneSetCount = 0;
  JsonArray sets = doc["zoneSets"].as<JsonArray>();
  if (sets.isNull()) return;
  for (JsonVariant setValue : sets) {
    if (config.zoneSetCount >= LW_MAX_ZONE_SETS) break;
    JsonArray zones = setValue.as<JsonArray>();
    if (zones.isNull()) continue;
    ZoneSetConfig& set = config.zoneSets[config.zoneSetCount];
    set.zoneCount = 0;
    for (JsonVariant zoneValue : zones) {
      if (set.zoneCount >= LW_MAX_ZONES) break;
      ZoneSetZone& zone = set.zones[set.zoneCount];
      zone.id = String(zoneValue["id"] | "");
      zone.mirrorSource = LW_ZONE_NO_MIRROR;
      zone.symmetryFlags = 0;
      if (zone.id.length() == 0) continue;
      if (decodeSetZoneRanges(zoneValue["r"], totalPixels, zone) != LwFlatRangesError::None) continue;
      if (zoneValue["continuous"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_CONTINUOUS;
      if (zoneValue["mirrorFlip"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_MIRROR_FLIP;
      if (zoneValue["sourceOnly"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_SOURCE_ONLY;
      set.zoneCount++;
    }
    if (set.zoneCount == 0) continue;
    // mirrorOf resolves inside the set once every zone of it is known.
    for (JsonVariant zoneValue : zones) {
      const uint8_t target = findSetZoneIndex(set, zoneValue["id"] | "");
      if (target == LW_ZONE_UNKNOWN_MIRROR) continue;
      if (!zoneValue["mirrorOf"].is<const char*>() || lwZoneSourceOnly(set.zones[target])) continue;
      const uint8_t source = findSetZoneIndex(set, zoneValue["mirrorOf"].as<const char*>());
      set.zones[target].mirrorSource =
          source == LW_ZONE_UNKNOWN_MIRROR || source == target ? LW_ZONE_NO_MIRROR : source;
    }
    config.zoneSetCount++;
  }
}

// Lenient parse. Strict validation (validateZoneSymmetryStrict) rejects every
// config this has to forgive, so anything unresolvable simply plays its own
// pattern here; the renderer additionally refuses to copy along a chain.
static void resolveZoneSymmetry(JsonDocument& doc, RuntimeConfig& config) {
  JsonArray zones = doc["zones"].as<JsonArray>();
  for (JsonVariant zoneValue : zones) {
    if (!zoneValue["mirrorOf"].is<const char*>()) continue;
    const uint8_t target = findParsedZoneIndex(config, zoneValue["id"] | "");
    if (target == LW_ZONE_UNKNOWN_MIRROR || lwZoneSourceOnly(config.zones[target])) continue;
    const uint8_t source =
        findParsedZoneIndex(config, zoneValue["mirrorOf"].as<const char*>());
    config.zones[target].mirrorSource =
        source == LW_ZONE_UNKNOWN_MIRROR || source == target ? LW_ZONE_NO_MIRROR : source;
  }

  uint8_t lookIndex = 0;
  for (JsonVariant lookValue : configLooksJson(doc)) {
    if (lookIndex >= config.lookCount) break;
    LookConfig& look = config.looks[lookIndex++];
    // A set look's mirrors come from its set, never from the look.
    if (look.zoneSet != 0) continue;
    JsonArray lookZones = lookValue["zones"].as<JsonArray>();
    for (JsonVariant zoneValue : lookZones) {
      if (!zoneValue["mirrorOf"].is<const char*>()) continue;
      const char* id = zoneValue["id"] | "";
      const uint8_t entry = findLookZoneEntry(look, id);
      const uint8_t target = findParsedZoneIndex(config, id);
      if (entry == LW_ZONE_UNKNOWN_MIRROR || target == LW_ZONE_UNKNOWN_MIRROR) continue;
      if (lwZoneSourceOnly(config.zones[target])) continue;
      const uint8_t source =
          findParsedZoneIndex(config, zoneValue["mirrorOf"].as<const char*>());
      look.zones[entry].mirrorSource =
          source == LW_ZONE_UNKNOWN_MIRROR || source == target ? LW_ZONE_NO_MIRROR : source;
    }
  }
}

static bool optionalJsonBool(JsonVariantConst value) {
  return value.isNull() || value.is<bool>();
}

template <typename Zone>
static bool zoneMirrorErrorMessageFor(const Zone* zones, uint8_t zoneCount, const uint8_t* sources,
                                      const String& prefix, String& message) {
  uint8_t badZone = 0;
  const LwZoneMirrorError error = lwValidateZoneMirrors(zones, zoneCount, sources, badZone);
  if (error == LwZoneMirrorError::None) return false;
  message = prefix + "zone " + zones[badZone].id + " " + lwZoneMirrorErrorText(error);
  const uint8_t source = sources[badZone];
  if (source < zoneCount && error != LwZoneMirrorError::SelfSource) {
    message += String(" (") + zones[source].id + ")";
  }
  return true;
}

static bool zoneMirrorErrorMessage(const RuntimeConfig& parsed, const uint8_t* sources,
                                   const String& prefix, String& message) {
  return zoneMirrorErrorMessageFor(parsed.zones, parsed.zoneCount, sources, prefix, message);
}

// Strict half of the contract, run on the already-parsed config so ids resolve
// against exactly the zones the card will render. Rules:
//   - continuous and mirrorFlip are booleans; mirrorOf is a non-empty zone id.
//   - mirrorOf names an existing zone, never the zone itself, never a zone that
//     itself mirrors (no chains), and never a zone sharing pixels with it.
//   - a kaleidoscope mapping may not target a continuous zone: its per-pixel
//     reflection lookup is defined on one range's own coordinates, and a
//     continuous run replaces those coordinates with the side's.
//   - each saved look is checked as it will actually play: its listed zones take
//     the entry's mirrorOf (none when absent), unlisted zones keep the live one.
static bool validateZoneSymmetryStrict(JsonDocument& doc, const RuntimeConfig& parsed,
                                       String& message) {
  uint8_t liveSources[LW_MAX_ZONES];
  for (uint8_t index = 0; index < LW_MAX_ZONES; index++) liveSources[index] = LW_ZONE_NO_MIRROR;

  JsonArray zones = doc["zones"].as<JsonArray>();
  for (JsonVariant zoneValue : zones) {
    const String id = String(zoneValue["id"] | "");
    if (!optionalJsonBool(zoneValue["continuous"])) {
      message = String("zone ") + id + " continuous must be a boolean";
      return false;
    }
    if (!optionalJsonBool(zoneValue["mirrorFlip"])) {
      message = String("zone ") + id + " mirrorFlip must be a boolean";
      return false;
    }
    if (!optionalJsonBool(zoneValue["sourceOnly"])) {
      message = String("zone ") + id + " sourceOnly must be a boolean";
      return false;
    }
    JsonVariantConst mirrorOf = zoneValue["mirrorOf"];
    if (mirrorOf.isNull()) continue;
    if (!mirrorOf.is<const char*>() || !mirrorOf.as<const char*>()[0]) {
      message = String("zone ") + id + " mirrorOf must be a zone id";
      return false;
    }
    const uint8_t target = findParsedZoneIndex(parsed, id.c_str());
    if (target == LW_ZONE_UNKNOWN_MIRROR) {
      message = String("zone ") + id + " is not a renderable zone";
      return false;
    }
    liveSources[target] = findParsedZoneIndex(parsed, mirrorOf.as<const char*>());
    if (liveSources[target] == LW_ZONE_UNKNOWN_MIRROR) {
      message = String("zone ") + id + " mirrors unknown zone " + mirrorOf.as<const char*>();
      return false;
    }
  }
  if (zoneMirrorErrorMessage(parsed, liveSources, "", message)) return false;

  for (uint8_t mappingIndex = 0; mappingIndex < parsed.kaleidoscopeMappingCount; mappingIndex++) {
    const KaleidoscopeMappingConfig& mapping = parsed.kaleidoscopeMappings[mappingIndex];
    const uint8_t zoneIndex = findParsedZoneIndex(parsed, mapping.zoneId.c_str());
    if (zoneIndex != LW_ZONE_UNKNOWN_MIRROR &&
        (parsed.zones[zoneIndex].symmetryFlags & LW_ZONE_FLAG_CONTINUOUS)) {
      message = String("kaleidoscope mapping ") + mapping.id +
                " cannot target continuous zone " + mapping.zoneId;
      return false;
    }
  }

  for (JsonVariant lookValue : configLooksJson(doc)) {
    JsonArray lookZones = lookValue["zones"].as<JsonArray>();
    if (lookZones.isNull()) continue;
    // A set look names zones of its own set; validateZoneSetsStrict owns it.
    if ((lookValue["zoneSet"] | 0) != 0) continue;
    const String lookId = String(lookValue["id"] | "");
    uint8_t lookSources[LW_MAX_ZONES];
    memcpy(lookSources, liveSources, sizeof(lookSources));
    for (JsonVariant zoneValue : lookZones) {
      const String id = String(zoneValue["id"] | "");
      if (!optionalJsonBool(zoneValue["mirrorFlip"])) {
        message = String("look ") + lookId + " zone " + id + " mirrorFlip must be a boolean";
        return false;
      }
      JsonVariantConst mirrorOf = zoneValue["mirrorOf"];
      if (!mirrorOf.isNull() && (!mirrorOf.is<const char*>() || !mirrorOf.as<const char*>()[0])) {
        message = String("look ") + lookId + " zone " + id + " mirrorOf must be a zone id";
        return false;
      }
      const uint8_t target = findParsedZoneIndex(parsed, id.c_str());
      if (target == LW_ZONE_UNKNOWN_MIRROR) continue;  // rejected earlier as unknown
      if (mirrorOf.isNull()) {
        lookSources[target] = LW_ZONE_NO_MIRROR;
        continue;
      }
      lookSources[target] = findParsedZoneIndex(parsed, mirrorOf.as<const char*>());
      if (lookSources[target] == LW_ZONE_UNKNOWN_MIRROR) {
        message = String("look ") + lookId + " zone " + id + " mirrors unknown zone " +
                  mirrorOf.as<const char*>();
        return false;
      }
    }
    if (zoneMirrorErrorMessage(parsed, lookSources, String("look ") + lookId + " ", message)) {
      return false;
    }
  }
  return true;
}

// Strict half of the zone-set contract (todo/plans/card-zone-sets.md), run on
// the raw document: every set is decoded here with the same decoder the lenient
// parse uses, so what is accepted is exactly what plays.
//   - zoneSets is an array of 1..LW_MAX_ZONE_SETS non-empty arrays of at most
//     LW_MAX_ZONES zones, each with a unique id and a valid flat "r".
//   - mirrors are validated inside their own set by the shared rules.
//   - zones[] (set 0) must exist, and no kaleidoscope mapping or provisional
//     project may ride along (both are bound to one geometry).
//   - looks[].zoneSet is a whole number 0..zoneSets.length; a look of set k
//     names only zones of that set and carries no mirrorOf.
static bool validateZoneSetsStrict(JsonDocument& doc, uint32_t totalPixels, String& message) {
  JsonVariantConst setsValue = doc["zoneSets"];
  uint8_t setCount = 0;
  if (!setsValue.isNull()) {
    if (!setsValue.is<JsonArrayConst>()) {
      message = "zoneSets must be an array";
      return false;
    }
    JsonArrayConst sets = setsValue.as<JsonArrayConst>();
    if (sets.size() == 0 || sets.size() > LW_MAX_ZONE_SETS) {
      message = String("zoneSets must hold 1 to ") + LW_MAX_ZONE_SETS + " arrangements";
      return false;
    }
    if (!doc["zones"].is<JsonArray>() || doc["zones"].as<JsonArray>().size() == 0) {
      message = "zoneSets need zones for the base arrangement";
      return false;
    }
    if (doc["provisional"] | false) {
      message = "zoneSets cannot be combined with provisional";
      return false;
    }
    JsonVariantConst kaleidoscope = doc["kaleidoscopeMappings"];
    if (!kaleidoscope.isNull() && !(kaleidoscope.is<JsonArrayConst>() &&
                                    kaleidoscope.as<JsonArrayConst>().size() == 0)) {
      message = "zoneSets cannot be combined with kaleidoscopeMappings";
      return false;
    }
    for (JsonVariantConst setValue : sets) {
      const String setLabel = String("zoneSets[") + (setCount + 1) + "] ";
      if (!setValue.is<JsonArrayConst>()) {
        message = setLabel + "must be an array of zones";
        return false;
      }
      JsonArrayConst zones = setValue.as<JsonArrayConst>();
      if (zones.size() == 0 || zones.size() > LW_MAX_ZONES) {
        message = setLabel + "must hold 1 to " + LW_MAX_ZONES + " zones";
        return false;
      }
      ZoneSetConfig set;
      for (JsonVariantConst zoneValue : zones) {
        ZoneSetZone& zone = set.zones[set.zoneCount];
        if (!zoneValue["id"].is<const char*>() || !zoneValue["id"].as<const char*>()[0]) {
          message = setLabel + "zone id missing";
          return false;
        }
        zone.id = String(zoneValue["id"].as<const char*>());
        for (uint8_t previous = 0; previous < set.zoneCount; previous++) {
          if (set.zones[previous].id == zone.id) {
            message = setLabel + "duplicate zone id " + zone.id;
            return false;
          }
        }
        const LwFlatRangesError rangeError = decodeSetZoneRanges(zoneValue["r"], totalPixels, zone);
        if (rangeError != LwFlatRangesError::None) {
          message = setLabel + "zone " + zone.id + " " + lwFlatRangesErrorText(rangeError);
          return false;
        }
        for (const char* flag : {"continuous", "mirrorFlip", "sourceOnly"}) {
          if (!optionalJsonBool(zoneValue[flag])) {
            message = setLabel + "zone " + zone.id + " " + flag + " must be a boolean";
            return false;
          }
        }
        JsonVariantConst label = zoneValue["label"];
        if (!label.isNull() && !label.is<const char*>()) {
          message = setLabel + "zone " + zone.id + " label must be a string";
          return false;
        }
        zone.mirrorSource = LW_ZONE_NO_MIRROR;
        zone.symmetryFlags = 0;
        if (zoneValue["continuous"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_CONTINUOUS;
        if (zoneValue["mirrorFlip"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_MIRROR_FLIP;
        if (zoneValue["sourceOnly"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_SOURCE_ONLY;
        set.zoneCount++;
      }
      uint8_t sources[LW_MAX_ZONES];
      for (uint8_t index = 0; index < LW_MAX_ZONES; index++) sources[index] = LW_ZONE_NO_MIRROR;
      uint8_t zoneIndex = 0;
      for (JsonVariantConst zoneValue : zones) {
        const uint8_t target = zoneIndex++;
        JsonVariantConst mirrorOf = zoneValue["mirrorOf"];
        if (mirrorOf.isNull()) continue;
        if (!mirrorOf.is<const char*>() || !mirrorOf.as<const char*>()[0]) {
          message = setLabel + "zone " + set.zones[target].id + " mirrorOf must be a zone id";
          return false;
        }
        sources[target] = findSetZoneIndex(set, mirrorOf.as<const char*>());
        if (sources[target] == LW_ZONE_UNKNOWN_MIRROR) {
          message = setLabel + "zone " + set.zones[target].id + " mirrors unknown zone " +
                    mirrorOf.as<const char*>();
          return false;
        }
      }
      if (zoneMirrorErrorMessageFor(set.zones, set.zoneCount, sources, setLabel, message)) {
        return false;
      }
      setCount++;
    }
  }

  for (JsonVariantConst lookValue : configLooksJson(doc)) {
    JsonVariantConst setValue = lookValue["zoneSet"];
    if (setValue.isNull()) continue;
    const String lookId = String(lookValue["id"] | "");
    if (!setValue.is<int32_t>() || setValue.as<int32_t>() < 0 ||
        setValue.as<int32_t>() > setCount) {
      message = String("look ") + lookId + " zoneSet must be a whole number from 0 to " + setCount;
      return false;
    }
    const int32_t setIndex = setValue.as<int32_t>();
    if (setIndex == 0) continue;
    JsonArrayConst setZones = doc["zoneSets"].as<JsonArrayConst>()[static_cast<size_t>(setIndex - 1)].as<JsonArrayConst>();
    for (JsonVariantConst lookZone : lookValue["zones"].as<JsonArrayConst>()) {
      const String id = String(lookZone["id"] | "");
      if (!lookZone["mirrorOf"].isNull()) {
        message = String("look ") + lookId + " zone " + id +
                  " cannot carry mirrorOf: its mirrors come from zoneSets[" + setIndex + "]";
        return false;
      }
      bool found = false;
      for (JsonVariantConst setZone : setZones) {
        if (id == (setZone["id"] | "")) found = true;
      }
      if (!found) {
        message = String("look ") + lookId + " zone " + id + " is not in zoneSets[" + setIndex + "]";
        return false;
      }
    }
  }
  return true;
}

void applyJsonToConfig(JsonDocument& doc, RuntimeConfig& config, RuntimeSource source) {
  resetConfig(config);
  config.source = source;
  config.mode = String(doc["mode"] | (source == SOURCE_SD ? "sd-sequence" : "website-flash"));
  config.pieceId = String(doc["piece"]["id"] | "");
  config.pieceName = String(doc["piece"]["name"] | "Lightweaver");
  config.projectRevision = doc["projectRevision"] | 0U;
  config.projectFingerprint = String(doc["projectFingerprint"] | "");
  config.productionJobId = String(doc["productionJobId"] | "");
  config.productionJobDigest = String(doc["productionJobDigest"] | "");
  config.wiringRevision = doc["wiringRevision"] | 0U;
  config.wiringDigest = String(doc["wiringDigest"] | "");
  config.provisionalProject = doc["provisional"] | false;
  config.startupLookId = String(doc["startupPatternId"] | doc["startupLook"] | "aurora");

  JsonObject led = doc["led"].as<JsonObject>();
  config.ledType = String(led["type"] | "WS2812B");
  config.ledColorOrder = String(led["colorOrder"] | "RGB");
  config.brightnessLimit = clampUnit(led["brightnessLimit"] | 0.65f);
  config.maxMilliamps = clampMilliamps(led["maxMilliamps"] | LW_DEFAULT_MAX_MILLIAMPS);
  // Record whether the number came from the owner or from us. The 1500 mA
  // fallback stays as the safety net either way — this only makes the
  // difference observable so /api/status can say which one is in force.
  config.maxMilliampsExplicit = !led["maxMilliamps"].isNull();

  JsonObject controlsJson = doc["controls"].as<JsonObject>();
  JsonObject encoder = controlsJson["encoder"].as<JsonObject>();
  config.controls.encoderA = encoder["a"] | 4;
  config.controls.encoderB = encoder["b"] | 5;
  config.controls.encoderPress = encoder["press"] | 0;
  config.controls.encoderPressAlt = encoder["alternatePress"] | 6;
  config.controls.rotateDirection = String(encoder["rotateDirection"] | "clockwise-brighter");
  config.controls.brightnessStep = encoder["brightnessStep"] | 18;
  config.controls.previous = controlsJson["previous"] | 7;
  config.controls.next = controlsJson["next"] | 8;
  config.controls.blackout = controlsJson["blackout"] | 9;
  config.controls.brightness = controlsJson["brightness"] | -1;
  config.controls.statusLed = controlsJson["statusLed"] | DEFAULT_STATUS_LED_PIN;

  JsonObject wifi = doc["wifi"].as<JsonObject>();
  if (!wifi.isNull()) {
    config.wifi.ssid = String(wifi["ssid"] | "");
    config.wifi.password = String(wifi["password"] | "");
    config.wifi.hostname = String(wifi["hostname"] | "lightweaver");
  }

  uint16_t totalPixels = 0;
  JsonArray outputs = doc["led"]["outputs"].as<JsonArray>();
  if (outputs.isNull()) outputs = doc["outputs"].as<JsonArray>();
  for (JsonVariant outputValue : outputs) {
    if (config.outputCount >= LW_MAX_OUTPUTS) break;
    JsonObject output = outputValue.as<JsonObject>();
    uint16_t pixels = clampOutputPixelsForRemaining(output["pixels"] | 0, totalPixels);
    if (pixels == 0) continue;
    OutputConfig& next = config.outputs[config.outputCount];
    next.id = String(output["id"] | "");
    next.name = String(output["name"] | next.id.c_str());
    next.pin = output["pin"] | 16;
    next.pixels = pixels;
    next.start = totalPixels;
    JsonArray segmentJson = output["segments"].as<JsonArray>();
    if (!segmentJson.isNull()) {
      for (JsonVariant segmentValue : segmentJson) {
        if (next.segmentCount >= LW_MAX_OUTPUT_SEGMENTS) break;
        JsonObject segment = segmentValue.as<JsonObject>();
        OutputSegmentConfig& parsedSegment = next.segments[next.segmentCount++];
        parsedSegment.id = String(segment["id"] | "segment");
        parsedSegment.count = segment["count"] | 0;
        parsedSegment.reversed = String(segment["direction"] | "forward") == "reverse";
      }
    }
    if (next.segmentCount == 0) {
      next.segmentCount = 1;
      next.segments[0].id = next.id + "-full";
      next.segments[0].count = pixels;
      next.segments[0].reversed = String(output["direction"] | "forward") == "reverse";
    }
    next.enabled = true;
    totalPixels += next.pixels;
    config.outputCount++;
  }

  parseZoneSets(doc, config, totalPixels);

  // Optional position table for shape looks: {"sha": 64 lowercase hex, "n": count}.
  // A malformed entry is ignored here; the strict half rejects it.
  config.shapeMapSha = "";
  config.shapeMapCount = 0;
  {
    JsonObjectConst shapeMap = doc["shapeMap"].as<JsonObjectConst>();
    if (!shapeMap.isNull()) {
      const String sha = String(shapeMap["sha"] | "");
      const uint32_t count = shapeMap["n"] | 0U;
      if (sha.length() == 64 && lwMediaIsLowerHex64(sha.c_str()) && count >= 1 &&
          count <= lightweaver::kShapeMapMaxPixels) {
        config.shapeMapSha = sha;
        config.shapeMapCount = static_cast<uint16_t>(count);
      }
    }
  }

  JsonArray looks = doc["looks"].as<JsonArray>();
  if (looks.isNull()) looks = doc["patterns"].as<JsonArray>();
  for (JsonVariant lookValue : looks) {
    if (config.lookCount >= LW_MAX_LOOKS) break;
    JsonObject lookJson = lookValue.as<JsonObject>();
    LookConfig& look = config.looks[config.lookCount];
    look.id = String(lookJson["id"] | "look");
    look.label = String(lookJson["label"] | look.id.c_str());
    look.mode = String(lookJson["mode"] | (config.mode == "sd-sequence" ? "sequence" : "procedural"));
    look.file = String(lookJson["file"] | "");
    look.sequenceBytes = lookJson["bytes"] | 0U;
    look.sequenceSha256 = String(lookJson["sha256"] | "");
    look.preset = String(lookJson["preset"] | look.id.c_str());
    look.fps = lookJson["fps"] | 24;
    look.loop = lookJson["loop"] | true;
    look.fadeOutMs = lookJson["fadeOutMs"] | 320;
    look.fadeInMs = lookJson["fadeInMs"] | 420;
    look.brightness = clampUnit(lookJson["brightness"] | 0.65f);
    {
      // An unknown set plays the base zones; strict validation rejects it.
      const int requestedSet = lookJson["zoneSet"] | 0;
      look.zoneSet = requestedSet > 0 && requestedSet <= config.zoneSetCount
          ? static_cast<uint8_t>(requestedSet) : 0;
    }
    JsonVariantConst recipeValue = lookJson["nativeRecipe"];
    if (recipeValue.isNull()) recipeValue = lookJson["recipe"];
    if (!recipeValue.isNull()) {
      lightweaver::RecipeParseError recipeError;
      if (lightweaver::parseNativeRecipeV1(
              recipeValue, measureJson(recipeValue), look.nativeRecipe, recipeError,
              totalPixels)) {
        mapColorJourneyPhasesToLogical(config, look.nativeRecipe);
        look.hasNativeRecipe = true;
        look.mode = "procedural";
        look.preset = look.id;
      }
    }
    JsonArray lookZones = lookJson["zones"].as<JsonArray>();
    if (!lookZones.isNull()) {
      for (JsonVariant lookZoneValue : lookZones) {
        if (look.zoneCount >= LW_MAX_ZONES) break;
        JsonObject zoneJson = lookZoneValue.as<JsonObject>();
        LookZoneConfig& zone = look.zones[look.zoneCount];
        zone.id = String(zoneJson["id"] | "");
        zone.label = String(zoneJson["label"] | zone.id.c_str());
        zone.patternId = String(zoneJson["patternId"] | "aurora");
        zone.brightness = clampUnit(zoneJson["brightness"] | 1.0f);
        zone.speed = clampSpeed(zoneJson["speed"] | 1.0f);
        zone.hueShift = clampHueShift(zoneJson["hueShift"] | 0);
        zone.customHue = clampByte(zoneJson["customHue"] | 32, 32);
        zone.customSaturation = clampByte(zoneJson["customSaturation"] | 230, 230);
        zone.customBreathe = zoneJson["customBreathe"] | false;
        zone.breatheLowerPct = constrain(int(zoneJson["breatheLowerPct"] | 85), 0, 100);
        zone.breatheUpperPct = constrain(int(zoneJson["breatheUpperPct"] | 100), zone.breatheLowerPct, 100);
        zone.breatheCycleSeconds = constrain(int(zoneJson["breatheCycleSeconds"] | 9), 4, 30);
        zone.customDrift = zoneJson["customDrift"] | false;
        zone.blackout = zoneJson["blackout"] | false;
        // mirrorOf is resolved to a zone index by resolveZoneSymmetry() once
        // the live zones below have been parsed.
        zone.mirrorSource = LW_ZONE_NO_MIRROR;
        zone.symmetryFlags = (zoneJson["mirrorFlip"] | false) ? LW_ZONE_FLAG_MIRROR_FLIP : 0;
        if (zone.id.length() > 0 && zone.patternId.length() > 0) look.zoneCount++;
      }
    }
    look.hasZoneLooks = look.zoneCount > 0;
    config.lookCount++;
  }

  // Zones — optional. If absent the caller falls back to the single-zone
  // default after this function returns.
  config.zoneCount = 0;
  JsonArray zones = doc["zones"].as<JsonArray>();
  if (!zones.isNull()) {
    config.syncZones = doc["syncZones"] | true;
    for (JsonVariant zoneValue : zones) {
      if (config.zoneCount >= LW_MAX_ZONES) break;
      JsonObject zoneJson = zoneValue.as<JsonObject>();
      ZoneConfig& zone = config.zones[config.zoneCount];
      zone.id = String(zoneJson["id"] | "");
      zone.label = String(zoneJson["label"] | zone.id.c_str());
      zone.patternId = String(zoneJson["patternId"] | "aurora");
      zone.brightness = clampUnit(zoneJson["brightness"] | 1.0f);
      zone.speed = clampSpeed(zoneJson["speed"] | 1.0f);
      zone.hueShift = clampHueShift(zoneJson["hueShift"] | 0);
      zone.customHue = clampByte(zoneJson["customHue"] | 32, 32);
      zone.customSaturation = clampByte(zoneJson["customSaturation"] | 230, 230);
      zone.customBreathe = zoneJson["customBreathe"] | false;
      zone.breatheLowerPct = constrain(int(zoneJson["breatheLowerPct"] | 85), 0, 100);
      zone.breatheUpperPct = constrain(int(zoneJson["breatheUpperPct"] | 100), zone.breatheLowerPct, 100);
      zone.breatheCycleSeconds = constrain(int(zoneJson["breatheCycleSeconds"] | 9), 4, 30);
      zone.customDrift = zoneJson["customDrift"] | false;
      zone.driftHueMin = zoneJson["driftHueMin"] | 0;
      zone.driftHueMax = zoneJson["driftHueMax"] | 255;
      zone.blackout = zoneJson["blackout"] | false;
      zone.mirrorSource = LW_ZONE_NO_MIRROR;
      zone.symmetryFlags = 0;
      if (zoneJson["continuous"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_CONTINUOUS;
      if (zoneJson["mirrorFlip"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_MIRROR_FLIP;
      if (zoneJson["sourceOnly"] | false) zone.symmetryFlags |= LW_ZONE_FLAG_SOURCE_ONLY;
      zone.rangeCount = 0;
      JsonArray ranges = zoneJson["ranges"].as<JsonArray>();
      if (!ranges.isNull()) {
        for (JsonVariant rangeValue : ranges) {
          if (zone.rangeCount >= LW_MAX_RANGES_PER_ZONE) break;
          JsonObject rangeJson = rangeValue.as<JsonObject>();
          zone.ranges[zone.rangeCount].start = clampRangeStart(rangeJson["start"] | 0, totalPixels);
          zone.ranges[zone.rangeCount].count = clampRangeCount(rangeJson["count"] | 0, zone.ranges[zone.rangeCount].start, totalPixels);
          if (zone.ranges[zone.rangeCount].count > 0) zone.rangeCount++;
        }
      }
      if (zone.rangeCount > 0) config.zoneCount++;
    }
  }
  resolveZoneSymmetry(doc, config);

  // Playlist — optional; absent means no sequencing (see PlaylistConfig in
  // LightweaverTypes.h). Decoded via decodePlaylistRecord() (Storage.h), the
  // same Arduino-free function test/test_playlist exercises natively, so the
  // cap-at-LW_MAX_PLAYLIST_ENTRIES / drop-the-rest behavior here is the real
  // parse path, not a reimplementation of it.
  PlaylistRecord playlistRecord;
  decodePlaylistRecord(doc["playlist"], playlistRecord, [](uint16_t dropped) {
    if (Serial) {
      Serial.print("Playlist config: dropped ");
      Serial.print(dropped);
      Serial.println(" entries past the playlist entry limit");
    }
  });
  config.playlist.enabled = playlistRecord.enabled;
  config.playlist.fadeMs = playlistRecord.fadeMs;
  config.playlist.entryCount = playlistRecord.entryCount;
  for (uint8_t i = 0; i < playlistRecord.entryCount; i++) {
    config.playlist.entries[i].patternId = String(playlistRecord.entries[i].patternId);
    config.playlist.entries[i].dwellSeconds = playlistRecord.entries[i].dwellSeconds;
  }
}

bool loadJsonString(const String& json, RuntimeConfig& config, RuntimeSource source, String& message) {
  JsonDocument doc(lwPsramJsonAllocator());
  DeserializationError error = deserializeJson(doc, json);
  if (error) {
    message = String("json parse failed: ") + error.c_str();
    return false;
  }
  OutputColorConfig parsedOutputColor;
  const char* outputColorErrorPath = nullptr;
  const char* outputColorErrorReason = nullptr;
  if (!parseOutputColorConfig(
          doc["led"],
          parsedOutputColor,
          outputColorErrorPath,
          outputColorErrorReason)) {
    message = String(outputColorErrorPath) + " " + outputColorErrorReason;
    return false;
  }
  applyJsonToConfig(doc, config, source);
  config.outputColor = parsedOutputColor;
  if (config.outputCount == 0 || config.lookCount == 0) {
    message = "config missing outputs or looks";
    return false;
  }
  message = "config loaded";
  return true;
}

bool supportedOutputPin(int pin) {
  return pin >= 0 && pin <= UINT8_MAX &&
         isApprovedProvisioningOutputGpio(static_cast<uint8_t>(pin));
}

bool isLowerHex(const String& value) {
  for (size_t i = 0; i < value.length(); i++) {
    char c = value[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

String sha256Hex(const String& value) {
  uint8_t digest[32] = {};
  mbedtls_sha256_ret(reinterpret_cast<const unsigned char*>(value.c_str()),
                     value.length(), digest, 0);
  char encoded[LW_WIRING_DIGEST_LENGTH + 1] = {};
  for (uint8_t i = 0; i < sizeof(digest); i++) {
    snprintf(encoded + (i * 2), 3, "%02x", digest[i]);
  }
  return String(encoded);
}

// This compact JSON is the cross-platform Lightweaver wiring-digest contract.
// Key and array order are significant and intentionally fixed. Version 2 adds
// the LED protocol; version 1 is retained only to migrate configs already
// persisted by firmware that stored led.type without binding it into the hash.
String calculateWiringDigest(JsonDocument& doc, bool bindLedType) {
  JsonDocument canonical(lwPsramJsonAllocator());
  JsonObject canonicalLed = canonical.to<JsonObject>();
  bindLedType = bindLedType && !doc["led"]["type"].isNull();
  String ledType = String(doc["led"]["type"] | "WS2812B");
  canonicalLed["version"] = bindLedType ? 2 : 1;
  if (bindLedType) canonicalLed["type"] = ledType;
  canonicalLed["colorOrder"] = String(doc["led"]["colorOrder"] | "RGB");
  canonicalLed["maxMilliamps"] =
      doc["led"]["maxMilliamps"] | LW_DEFAULT_MAX_MILLIAMPS;
  JsonArray sourceOutputs = doc["led"]["outputs"].as<JsonArray>();
  if (sourceOutputs.isNull()) sourceOutputs = doc["outputs"].as<JsonArray>();
  JsonArray canonicalOutputs = canonicalLed["outputs"].to<JsonArray>();
  for (JsonVariant outputValue : sourceOutputs) {
    JsonObject source = outputValue.as<JsonObject>();
    JsonObject canonicalOutput = canonicalOutputs.add<JsonObject>();
    String outputId = String(source["id"] | "");
    uint16_t pixels = source["pixels"] | 0;
    canonicalOutput["id"] = outputId;
    canonicalOutput["pin"] = source["pin"] | 16;
    canonicalOutput["pixels"] = pixels;
    JsonArray canonicalSegments = canonicalOutput["segments"].to<JsonArray>();
    JsonArray sourceSegments = source["segments"].as<JsonArray>();
    if (sourceSegments.isNull()) {
      JsonObject canonicalSegment = canonicalSegments.add<JsonObject>();
      canonicalSegment["id"] = outputId + "-full";
      canonicalSegment["count"] = pixels;
      canonicalSegment["direction"] = String(source["direction"] | "forward");
    } else {
      for (JsonVariant segmentValue : sourceSegments) {
        JsonObject segment = segmentValue.as<JsonObject>();
        JsonObject canonicalSegment = canonicalSegments.add<JsonObject>();
        canonicalSegment["id"] = String(segment["id"] | "segment");
        canonicalSegment["count"] = segment["count"] | 0;
        canonicalSegment["direction"] = String(segment["direction"] | "forward");
      }
    }
  }
  String serialized;
  serializeJson(canonical, serialized);
  return sha256Hex(serialized);
}

String calculateWiringDigest(JsonDocument& doc) {
  return calculateWiringDigest(doc, !doc["led"]["type"].isNull());
}

bool upgradeLegacyNvsWiringDigest(String& json) {
  JsonDocument doc(lwPsramJsonAllocator());
  if (deserializeJson(doc, json) || doc["led"]["type"].isNull()) return false;

  String suppliedDigest = String(doc["wiringDigest"] | "");
  String currentDigest = calculateWiringDigest(doc, true);
  if (suppliedDigest == currentDigest) return false;

  String legacyDigest = calculateWiringDigest(doc, false);
  if (suppliedDigest != legacyDigest) return false;

  doc["wiringDigest"] = currentDigest;
  json = "";
  serializeJson(doc, json);
  return true;
}

bool isSafeProductionJobId(const String& value) {
  if (!value.length() || value.length() > LW_PRODUCTION_JOB_ID_MAX_LENGTH) return false;
  for (size_t i = 0; i < value.length(); i++) {
    char c = value[i];
    bool alphanumeric = (c >= '0' && c <= '9') ||
                        (c >= 'A' && c <= 'Z') ||
                        (c >= 'a' && c <= 'z');
    if (!alphanumeric && c != '.' && c != '_' && c != ':' && c != '-') return false;
    if (i == 0 && !alphanumeric) return false;
  }
  return true;
}

bool exactJsonInteger(JsonVariantConst value, int32_t minimum, int32_t maximum,
                      int32_t& result) {
  if (value.isNull() || !value.is<int32_t>()) return false;
  result = value.as<int32_t>();
  return result >= minimum && result <= maximum;
}

bool validateKaleidoscopeMappingsStrict(JsonDocument& doc,
                                        uint16_t totalPixels,
                                        RuntimeConfig& parsed,
                                        String& message) {
  parsed.kaleidoscopeMappingCount = 0;
  parsed.kaleidoscopePointPoolCount = 0;
  JsonVariantConst mappingsValue = doc["kaleidoscopeMappings"];
  if (mappingsValue.isNull()) return true;
  if (!mappingsValue.is<JsonArrayConst>()) {
    message = "kaleidoscopeMappings must be an array";
    return false;
  }
  JsonArrayConst mappings = mappingsValue.as<JsonArrayConst>();
  if (mappings.size() > LW_MAX_KALEIDOSCOPE_MAPPINGS) {
    message = "kaleidoscope mapping count exceeds limit";
    return false;
  }

  uint16_t aggregateOffsets = 0;
  for (JsonVariantConst mappingValue : mappings) {
    const uint8_t mappingIndex = parsed.kaleidoscopeMappingCount;
    if (!mappingValue.is<JsonObjectConst>()) {
      message = String("kaleidoscope mapping ") + mappingIndex + " must be an object";
      return false;
    }
    JsonObjectConst mappingJson = mappingValue.as<JsonObjectConst>();
    if (mappingJson.size() != 7 || !mappingJson["id"].is<const char*>() ||
        !mappingJson["zoneId"].is<const char*>()) {
      message = String("kaleidoscope mapping ") + mappingIndex + " has invalid fields";
      return false;
    }
    const String id = String(mappingJson["id"].as<const char*>());
    const String zoneId = String(mappingJson["zoneId"].as<const char*>());
    if (!id.length() || !zoneId.length()) {
      message = String("kaleidoscope mapping ") + mappingIndex + " requires id and zoneId";
      return false;
    }
    for (uint8_t previous = 0; previous < mappingIndex; previous++) {
      if (parsed.kaleidoscopeMappings[previous].id == id) {
        message = String("duplicate kaleidoscope mapping id ") + id;
        return false;
      }
    }
    const ZoneConfig* owningZone = nullptr;
    for (uint8_t zoneIndex = 0; zoneIndex < parsed.zoneCount; zoneIndex++) {
      if (parsed.zones[zoneIndex].id == zoneId) owningZone = &parsed.zones[zoneIndex];
    }
    if (!owningZone) {
      message = String("unknown kaleidoscope zone ") + zoneId;
      return false;
    }

    int32_t pixelCountValue = 0;
    int32_t pointCountValue = 0;
    int32_t startLedValue = 0;
    if (!exactJsonInteger(mappingJson["pixelCount"], 2, LW_MAX_PIXELS, pixelCountValue) ||
        pixelCountValue > totalPixels ||
        !exactJsonInteger(mappingJson["pointCount"], 2, pixelCountValue, pointCountValue) ||
        !exactJsonInteger(mappingJson["startLed"], 0, pixelCountValue - 1, startLedValue)) {
      message = String("kaleidoscope mapping ") + id + " has invalid pixel or point fields";
      return false;
    }
    if (!mappingJson["offsets"].is<JsonArrayConst>()) {
      message = String("kaleidoscope mapping ") + id + " offsets must be an array";
      return false;
    }
    JsonArrayConst offsets = mappingJson["offsets"].as<JsonArrayConst>();
    if (offsets.size() != static_cast<size_t>(pointCountValue) ||
        aggregateOffsets + offsets.size() > LW_MAX_KALEIDOSCOPE_OFFSETS) {
      message = String("kaleidoscope mapping ") + id + " offsets exceed limits";
      return false;
    }

    KaleidoscopeMappingConfig& destination = parsed.kaleidoscopeMappings[mappingIndex];
    resetKaleidoscopeMapping(destination);
    destination.id = id;
    destination.zoneId = zoneId;
    destination.pixelCount = static_cast<uint16_t>(pixelCountValue);
    destination.pointCount = static_cast<uint16_t>(pointCountValue);
    destination.startLed = static_cast<uint16_t>(startLedValue);
    destination.pointPoolStart = aggregateOffsets;
    for (JsonVariantConst offsetValue : offsets) {
      int32_t offset = 0;
      if (!exactJsonInteger(offsetValue, -(pixelCountValue - 1), pixelCountValue - 1, offset)) {
        message = String("kaleidoscope mapping ") + id + " has invalid offset";
        return false;
      }
      parsed.kaleidoscopeOffsets[aggregateOffsets++] = static_cast<int16_t>(offset);
    }

    if (!mappingJson["spans"].is<JsonArrayConst>()) {
      message = String("kaleidoscope mapping ") + id + " spans must be an array";
      return false;
    }
    JsonArrayConst spans = mappingJson["spans"].as<JsonArrayConst>();
    if (spans.size() == 0 || spans.size() > LW_MAX_KALEIDOSCOPE_SPANS) {
      message = String("kaleidoscope mapping ") + id + " span count exceeds limits";
      return false;
    }
    for (JsonVariantConst spanValue : spans) {
      if (!spanValue.is<JsonObjectConst>()) {
        message = String("kaleidoscope mapping ") + id + " span must be an object";
        return false;
      }
      JsonObjectConst spanJson = spanValue.as<JsonObjectConst>();
      if (spanJson.size() != 4) {
        message = String("kaleidoscope mapping ") + id + " span has invalid fields";
        return false;
      }
      int32_t start = 0;
      int32_t count = 0;
      int32_t sourceStart = 0;
      int32_t sourceStep = 0;
      if (!exactJsonInteger(spanJson["start"], 0, totalPixels - 1, start) ||
          !exactJsonInteger(spanJson["count"], 1, totalPixels, count) ||
          static_cast<uint32_t>(start) + count > totalPixels ||
          !exactJsonInteger(spanJson["sourceStart"], 0, pixelCountValue - 1, sourceStart) ||
          !exactJsonInteger(spanJson["sourceStep"], -1, 1, sourceStep) ||
          sourceStep == 0) {
        message = String("kaleidoscope mapping ") + id + " has invalid span";
        return false;
      }
      KaleidoscopeSpan& span = destination.spans[destination.spanCount++];
      span.start = static_cast<uint16_t>(start);
      span.count = static_cast<uint16_t>(count);
      span.sourceStart = static_cast<uint16_t>(sourceStart);
      span.sourceStep = static_cast<int8_t>(sourceStep);
    }
    if (!validateKaleidoscopeSpans(destination.spans, destination.spanCount,
                                  destination.pixelCount, totalPixels)) {
      message = String("kaleidoscope mapping ") + id +
          " spans wrap, overlap, or do not exactly cover source LEDs";
      return false;
    }
    for (uint8_t spanIndex = 0; spanIndex < destination.spanCount; spanIndex++) {
      if (!kaleidoscopeSpanWithinRanges(
              destination.spans[spanIndex], owningZone->ranges, owningZone->rangeCount)) {
        message = String("kaleidoscope mapping ") + id +
            " contains pixels outside its declared zone ranges";
        return false;
      }
    }
    for (uint8_t previous = 0; previous < mappingIndex; previous++) {
      const KaleidoscopeMappingConfig& prior = parsed.kaleidoscopeMappings[previous];
      if (kaleidoscopeSpansOverlapGlobal(destination.spans, destination.spanCount,
                                         prior.spans, prior.spanCount)) {
        message = String("kaleidoscope mapping ") + id +
            " overlaps global pixels from another mapping";
        return false;
      }
    }
    if (!deriveKaleidoscopePoints(
            destination.pixelCount, destination.pointCount, destination.startLed,
            parsed.kaleidoscopeOffsets + destination.pointPoolStart,
            parsed.kaleidoscopeOrderedPoints + destination.pointPoolStart)) {
      message = String("kaleidoscope mapping ") + id + " reflection points collide or cross";
      return false;
    }
    parsed.kaleidoscopePointPoolCount = aggregateOffsets;
    parsed.kaleidoscopeMappingCount++;
  }
  return true;
}

// Strict half of the shape-map contract: an absent shapeMap is fine; a present
// one is {"sha": 64 lowercase hex, "n": whole number} and n is exactly the
// piece's pixel total (a table for another count could never be played).
static bool validateShapeMapStrict(JsonDocument& doc, uint32_t totalPixels, String& message) {
  JsonVariantConst value = doc["shapeMap"];
  if (value.isNull()) return true;
  if (!value.is<JsonObjectConst>()) {
    message = "shapeMap must be an object";
    return false;
  }
  JsonVariantConst sha = value["sha"];
  if (!sha.is<const char*>() || strlen(sha.as<const char*>()) != 64 ||
      !lwMediaIsLowerHex64(sha.as<const char*>())) {
    message = "shapeMap.sha must be 64 lowercase hex characters";
    return false;
  }
  JsonVariantConst count = value["n"];
  if (!count.is<uint32_t>() || count.as<uint32_t>() < 1 ||
      count.as<uint32_t>() > lightweaver::kShapeMapMaxPixels ||
      count.as<uint32_t>() != totalPixels) {
    message = "shapeMap.n must equal the piece's pixel total, at most 16384";
    return false;
  }
  return true;
}

bool validateRuntimeConfigJsonStrict(const String& json,
                                     RuntimeConfig& parsed,
                                     String& message,
                                     RuntimeSource source = SOURCE_NVS) {
  JsonDocument doc(lwPsramJsonAllocator());
  DeserializationError error = deserializeJson(doc, json);
  if (error) {
    message = String("json parse failed: ") + error.c_str();
    return false;
  }

  JsonVariant revision = doc["projectRevision"];
  String fingerprint = String(doc["projectFingerprint"] | "");
  if (!revision.isNull() && !revision.is<uint32_t>()) {
    message = "project revision must be a non-negative integer";
    return false;
  }
  if ((!revision.isNull() || fingerprint.length()) &&
      (fingerprint.length() < 16 || fingerprint.length() > LW_PROJECT_FINGERPRINT_MAX_LENGTH ||
       !isLowerHex(fingerprint))) {
    message = "project fingerprint must be 16 to 64 lowercase hex characters";
    return false;
  }
  if (fingerprint.length() && revision.isNull()) {
    message = "project fingerprint requires a project revision";
    return false;
  }
  JsonVariant provisionalValue = doc["provisional"];
  if (!provisionalValue.isNull() && !provisionalValue.is<bool>()) {
    message = "provisional must be a boolean";
    return false;
  }
  String productionJobId = String(doc["productionJobId"] | "");
  if (productionJobId.length() && !isSafeProductionJobId(productionJobId)) {
    message = "production job id must use 1 to 96 safe characters";
    return false;
  }
  String productionJobDigest = String(doc["productionJobDigest"] | "");
  if (productionJobDigest.length() &&
      (productionJobDigest.length() != LW_PRODUCTION_JOB_DIGEST_LENGTH || !isLowerHex(productionJobDigest))) {
    message = "production job digest must be 64 lowercase hex characters";
    return false;
  }
  if (static_cast<bool>(productionJobId.length()) !=
      static_cast<bool>(productionJobDigest.length())) {
    message = "production job id and digest must be provided together";
    return false;
  }

  JsonVariant wiringRevisionValue = doc["wiringRevision"];
  uint32_t wiringRevision = wiringRevisionValue | 0U;
  String wiringDigest = String(doc["wiringDigest"] | "");
  if (!wiringRevisionValue.isNull() && !wiringRevisionValue.is<uint32_t>()) {
    message = "wiring revision must be a non-negative integer";
    return false;
  }
  if (wiringDigest.length() &&
      (wiringDigest.length() != LW_WIRING_DIGEST_LENGTH || !isLowerHex(wiringDigest))) {
    message = "wiring digest must be 64 lowercase hex characters";
    return false;
  }
  if (static_cast<bool>(wiringRevision) != static_cast<bool>(wiringDigest.length())) {
    message = "wiring revision and digest must be provided together";
    return false;
  }
  if (productionJobId.length() && wiringRevision == 0) {
    message = "production wiring revision must be a positive integer";
    return false;
  }
  if (productionJobId.length() &&
      (wiringDigest.length() != LW_WIRING_DIGEST_LENGTH || !isLowerHex(wiringDigest))) {
    message = "production wiring digest must be 64 lowercase hex characters";
    return false;
  }

  String ledType = String(doc["led"]["type"] | "WS2812B");
  if (ledType != "WS2812B" && ledType != "WS2815") {
    message = "led type must be WS2812B or WS2815";
    return false;
  }

  JsonArray outputJson = doc["led"]["outputs"].as<JsonArray>();
  if (outputJson.isNull()) outputJson = doc["outputs"].as<JsonArray>();
  if (outputJson.isNull() || outputJson.size() == 0) {
    message = "config missing outputs";
    return false;
  }
  if (outputJson.size() > LW_MAX_OUTPUTS) {
    message = String("more than ") + LW_MAX_OUTPUTS + " outputs are not supported";
    return false;
  }

  JsonVariant maxMilliampsValue = doc["led"]["maxMilliamps"];
  long maxMilliamps = maxMilliampsValue | static_cast<long>(LW_DEFAULT_MAX_MILLIAMPS);
  if (!maxMilliampsValue.isNull() && !maxMilliampsValue.is<uint32_t>()) {
    message = "unsafe LED current limit";
    return false;
  }
  if (productionJobId.length() &&
      (maxMilliampsValue.isNull() || maxMilliamps < static_cast<long>(LW_MIN_PRODUCTION_MILLIAMPS) ||
       maxMilliamps > static_cast<long>(LW_MAX_MILLIAMPS))) {
    message = String("production config requires a current limit between 100 and ") +
              LW_MAX_MILLIAMPS + " milliamps";
    return false;
  }
  if (maxMilliamps < 0 || maxMilliamps > static_cast<long>(LW_MAX_MILLIAMPS)) {
    message = "unsafe LED current limit";
    return false;
  }
  if (wiringDigest.length() && calculateWiringDigest(doc) != wiringDigest) {
    message = "wiring digest does not match physical configuration";
    return false;
  }
  float brightnessLimit = doc["led"]["brightnessLimit"] | 0.65f;
  if (brightnessLimit < 0.0f || brightnessLimit > 1.0f) {
    message = "brightness limit must be between 0 and 1";
    return false;
  }

  int controlPins[] = {
    doc["controls"]["encoder"]["a"] | 4,
    doc["controls"]["encoder"]["b"] | 5,
    doc["controls"]["encoder"]["press"] | 0,
    doc["controls"]["encoder"]["alternatePress"] | 6,
    doc["controls"]["previous"] | 7,
    doc["controls"]["next"] | 8,
    doc["controls"]["blackout"] | 9,
    doc["controls"]["brightness"] | -1,
    doc["controls"]["statusLed"] | int(DEFAULT_STATUS_LED_PIN),
  };
  uint8_t outputPins[LW_MAX_OUTPUTS] = {};
  String outputIds[LW_MAX_OUTPUTS];
  uint32_t totalPixels = 0;
  uint8_t outputIndex = 0;
  for (JsonVariant value : outputJson) {
    JsonObject output = value.as<JsonObject>();
    int pin = output["pin"] | 16;
    int pixels = output["pixels"] | 0;
    String id = String(output["id"] | "");
    if (!supportedOutputPin(pin)) {
      message = String("unsupported output pin ") + pin;
      return false;
    }
    for (uint8_t i = 0; i < outputIndex; i++) {
      if (outputPins[i] == pin) {
        message = String("duplicate output pin ") + pin;
        return false;
      }
      if (id.length() && outputIds[i] == id) {
        message = String("duplicate output id ") + id;
        return false;
      }
    }
    for (int controlPin : controlPins) {
      if (controlPin >= 0 && pin == controlPin) {
        message = String("output pin conflicts with controls: ") + pin;
        return false;
      }
    }
    if (pixels <= 0) {
      message = "output pixel count must be positive";
      return false;
    }
    JsonArray segments = output["segments"].as<JsonArray>();
    if (!segments.isNull()) {
      if (segments.size() == 0 || segments.size() > LW_MAX_OUTPUT_SEGMENTS) {
        message = "output segment count is invalid";
        return false;
      }
      uint32_t segmentPixels = 0;
      for (JsonVariant segmentValue : segments) {
        JsonObject segment = segmentValue.as<JsonObject>();
        int count = segment["count"] | 0;
        String direction = String(segment["direction"] | "");
        if (count <= 0 || (direction != "forward" && direction != "reverse")) {
          message = "output segment is invalid";
          return false;
        }
        segmentPixels += count;
      }
      if (segmentPixels != static_cast<uint32_t>(pixels)) {
        message = "output segments must sum to output pixels";
        return false;
      }
    }
    totalPixels += static_cast<uint32_t>(pixels);
    if (totalPixels > LW_MAX_PIXELS) {
      message = String("pixel total exceeds ") + LW_MAX_PIXELS;
      return false;
    }
    outputPins[outputIndex] = static_cast<uint8_t>(pin);
    outputIds[outputIndex] = id;
    outputIndex++;
  }

  String configMode = String(doc["mode"] | (source == SOURCE_SD ? "sd-sequence" : "website-flash"));
  JsonArray looks = doc["looks"].as<JsonArray>();
  if (looks.isNull()) looks = doc["patterns"].as<JsonArray>();
  if (looks.isNull() || looks.size() == 0 || looks.size() > LW_MAX_LOOKS) {
    message = "config missing looks or exceeds look limit";
    return false;
  }
  String lookIds[LW_MAX_LOOKS];
  uint8_t lookCount = 0;
  for (JsonVariant value : looks) {
    JsonObject look = value.as<JsonObject>();
    String id = String(look["id"] | "");
    String preset = String(look["preset"] | id.c_str());
    if (!id.length()) {
      message = "look id missing";
      return false;
    }
    for (uint8_t i = 0; i < lookCount; i++) {
      if (lookIds[i] == id) {
        message = String("duplicate look id ") + id;
        return false;
      }
    }
    lookIds[lookCount++] = id;
    JsonVariantConst recipeValue = look["nativeRecipe"];
    if (recipeValue.isNull()) recipeValue = look["recipe"];
    bool hasNativeRecipe = !recipeValue.isNull();
    if (hasNativeRecipe) {
      if (id.length() > lightweaver::LW_RECIPE_MAX_ID_BYTES ||
          preset.length() > lightweaver::LW_RECIPE_MAX_ID_BYTES) {
        message = "native recipe route id exceeds supported limit";
        return false;
      }
      lightweaver::NativeRecipe nativeRecipe;
      lightweaver::RecipeParseError recipeError;
      if (!lightweaver::parseNativeRecipeV1(
              recipeValue, measureJson(recipeValue), nativeRecipe, recipeError,
              static_cast<uint16_t>(totalPixels))) {
        message = String(recipeError.path ? recipeError.path : "recipe") + " " +
                  (recipeError.message ? recipeError.message : "is invalid");
        return false;
      }
    }
    const char* explicitMode = look["mode"] | nullptr;
    bool explicitModePresent = explicitMode != nullptr;
    bool requiresSequenceMetadata = effectiveLookRequiresSequenceMetadata(
        explicitModePresent,
        explicitModePresent && String(explicitMode) == "sequence",
        configMode == "sd-sequence",
        hasNativeRecipe);
    if (requiresSequenceMetadata) {
      uint32_t bytes = look["bytes"] | 0U;
      String sha256 = String(look["sha256"] | "");
      if (bytes == 0 || sha256.length() != 64 || !isLowerHex(sha256)) {
        message = "sequence look requires declared bytes and sha256";
        return false;
      }
    }
  }
  String startup = String(doc["startupPatternId"] | doc["startupLook"] | "aurora");
  bool startupFound = false;
  for (JsonVariant value : looks) {
    JsonObject look = value.as<JsonObject>();
    String id = String(look["id"] | "");
    String preset = String(look["preset"] | id.c_str());
    if (startup == id || startup == preset) startupFound = true;
  }
  if (!startupFound) {
    message = String("unknown startup look ") + startup;
    return false;
  }

  String zoneIds[LW_MAX_ZONES];
  uint8_t zoneCount = 0;
  JsonArray zones = doc["zones"].as<JsonArray>();
  if (!zones.isNull()) {
    if (zones.size() > LW_MAX_ZONES) {
      message = "zone count exceeds limit";
      return false;
    }
    for (JsonVariant value : zones) {
      JsonObject zone = value.as<JsonObject>();
      int breatheLower = zone["breatheLowerPct"] | 85;
      int breatheUpper = zone["breatheUpperPct"] | 100;
      int breatheCycle = zone["breatheCycleSeconds"] | 9;
      if ((!zone["breatheLowerPct"].isNull() && !zone["breatheLowerPct"].is<int>()) ||
          (!zone["breatheUpperPct"].isNull() && !zone["breatheUpperPct"].is<int>()) ||
          (!zone["breatheCycleSeconds"].isNull() && !zone["breatheCycleSeconds"].is<int>()) ||
          breatheLower < 0 || breatheLower > 100 || breatheUpper < breatheLower || breatheUpper > 100 ||
          breatheCycle < 4 || breatheCycle > 30) {
        message = "invalid breathe settings";
        return false;
      }
      String id = String(zone["id"] | "");
      if (!id.length()) {
        message = "zone id missing";
        return false;
      }
      for (uint8_t i = 0; i < zoneCount; i++) {
        if (zoneIds[i] == id) {
          message = String("duplicate zone id ") + id;
          return false;
        }
      }
      zoneIds[zoneCount++] = id;
      JsonArray ranges = zone["ranges"].as<JsonArray>();
      if (ranges.isNull() || ranges.size() == 0 || ranges.size() > LW_MAX_RANGES_PER_ZONE) {
        message = String("invalid ranges for zone ") + id;
        return false;
      }
      for (JsonVariant rangeValue : ranges) {
        JsonObject range = rangeValue.as<JsonObject>();
        int start = range["start"] | -1;
        int count = range["count"] | 0;
        if (start < 0 || count <= 0 || uint32_t(start) + uint32_t(count) > totalPixels) {
          message = String("zone range exceeds pixel total for ") + id;
          return false;
        }
      }
    }
  }

  if (!validateZoneSetsStrict(doc, totalPixels, message)) return false;
  if (!validateShapeMapStrict(doc, totalPixels, message)) return false;

  for (JsonVariant value : looks) {
    JsonArray lookZones = value["zones"].as<JsonArray>();
    for (JsonVariant zoneValue : lookZones) {
      JsonObject lookZone = zoneValue.as<JsonObject>();
      int breatheLower = lookZone["breatheLowerPct"] | 85;
      int breatheUpper = lookZone["breatheUpperPct"] | 100;
      int breatheCycle = lookZone["breatheCycleSeconds"] | 9;
      if ((!lookZone["breatheLowerPct"].isNull() && !lookZone["breatheLowerPct"].is<int>()) ||
          (!lookZone["breatheUpperPct"].isNull() && !lookZone["breatheUpperPct"].is<int>()) ||
          (!lookZone["breatheCycleSeconds"].isNull() && !lookZone["breatheCycleSeconds"].is<int>()) ||
          breatheLower < 0 || breatheLower > 100 || breatheUpper < breatheLower || breatheUpper > 100 ||
          breatheCycle < 4 || breatheCycle > 30) {
        message = "invalid saved-look breathe settings";
        return false;
      }
      String id = String(zoneValue["id"] | "");
      bool found = false;
      for (uint8_t i = 0; i < zoneCount; i++) if (zoneIds[i] == id) found = true;
      // A look of zone set k names that set's zones, checked by validateZoneSetsStrict.
      if ((value["zoneSet"] | 0) != 0) found = true;
      if (!found) {
        message = String("unknown zone reference ") + id;
        return false;
      }
    }
  }

  JsonVariant playlistValue = doc["playlist"];
  if (!playlistValue.isNull()) {
    if (!playlistValue.is<JsonObjectConst>()) {
      message = "playlist must be an object";
      return false;
    }
    JsonVariant enabledValue = playlistValue["enabled"];
    if (!enabledValue.isNull() && !enabledValue.is<bool>()) {
      message = "playlist.enabled must be a boolean";
      return false;
    }
    JsonVariant fadeMsValue = playlistValue["fadeMs"];
    if (!fadeMsValue.isNull() && !fadeMsValue.is<int>()) {
      message = "playlist.fadeMs must be an integer";
      return false;
    }
    // Entry count is never rejected here — past LW_MAX_PLAYLIST_ENTRIES the
    // real parse (decodePlaylistRecord, called from applyJsonToConfig() via
    // loadJsonString() below) drops the rest and logs it; that is the
    // documented behavior, not a validation failure. Only per-entry field
    // TYPES are checked strictly, same as the zone/look breathe fields above.
    JsonArray playlistEntries = playlistValue["entries"].as<JsonArray>();
    if (!playlistEntries.isNull()) {
      for (JsonVariant entryValue : playlistEntries) {
        JsonObject entry = entryValue.as<JsonObject>();
        JsonVariant patternIdValue = entry["patternId"];
        if (!patternIdValue.isNull() && !patternIdValue.is<const char*>()) {
          message = "playlist entry patternId must be a string";
          return false;
        }
        JsonVariant dwellValue = entry["dwellSeconds"];
        if (!dwellValue.isNull() && !dwellValue.is<int>()) {
          message = "playlist entry dwellSeconds must be an integer";
          return false;
        }
      }
    }
  }

  if (!loadJsonString(json, parsed, source, message)) return false;
  if (!validateKaleidoscopeMappingsStrict(
          doc, static_cast<uint16_t>(totalPixels), parsed, message)) return false;
  if (!validateZoneSymmetryStrict(doc, parsed, message)) return false;
  parsed.configDigest = sha256Hex(json);
  return true;
}

bool mountRuntimeSd(String& message) {
  if (!SD.begin(LW_SD_CS)) {
    message = "sd unavailable";
    return false;
  }
  return true;
}

bool loadSdConfig(RuntimeConfig& config, String& message, bool& mounted) {
  if (!mounted) {
    mounted = mountRuntimeSd(message);
  }
  if (!mounted) return false;
  File profileFile = SD.open("/lightweaver.json", FILE_READ);
  if (!profileFile) {
    message = "sd missing /lightweaver.json";
    return false;
  }
  String json = profileFile.readString();
  profileFile.close();
  JsonDocument profile;
  if (deserializeJson(profile, json)) {
    message = "sd profile parse failed";
    return false;
  }
  char cardId[16] = {};
  snprintf(cardId, sizeof(cardId), "lw-%012llx",
           static_cast<unsigned long long>(ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL));
  if (String(profile["cardId"] | "") != cardId) {
    message = "sd project is not bound to this card";
    return false;
  }
  bool valid = validateRuntimeConfigJsonStrict(json, config, message, SOURCE_SD);
  if (valid) config.source = SOURCE_SD;
  return valid;
}

ProvisioningStorageState readNvsString(Preferences& prefs,
                                       const char* key,
                                       String& value,
                                       String& message) {
  if (isKnownGoodKey(key)) {
    if (!hasKnownGood(prefs)) return ProvisioningStorageState::Absent;
    if (currentConfigStoreMode(prefs) == lightweaver::ConfigStoreMode::Unavailable) {
      message = String("project file store unavailable: ") + key;
      return ProvisioningStorageState::Error;
    }
    const char* liveBlob = slotBlobKey(liveSlot(prefs));
    // A slot file shadows the slot's NVS keys, so their type is irrelevant.
    if (!lightweaver::slotProjectInFile(configFs(), prefs, liveSlot(prefs)) &&
        (prefs.isKey(liveBlob)
            ? prefs.getType(liveBlob) != PT_BLOB
            : prefs.getType(slotStringKey(liveSlot(prefs))) != PT_STR)) {
      message = String("nvs value has invalid type: ") + key;
      return ProvisioningStorageState::Error;
    }
    value = readKnownGood(prefs);
    if (!value.length()) {
      message = String("nvs value read failed or empty: ") + key;
      return ProvisioningStorageState::Error;
    }
    return ProvisioningStorageState::Present;
  }
  if (isCandidateKey(key)) {
    if (!hasCandidateConfig(prefs)) return ProvisioningStorageState::Absent;
    if (currentConfigStoreMode(prefs) == lightweaver::ConfigStoreMode::Unavailable) {
      message = String("project file store unavailable: ") + key;
      return ProvisioningStorageState::Error;
    }
    const uint8_t cdSlot = candidateSlot(prefs);
    const char* cdBlob = slotBlobKey(cdSlot);
    if (!lightweaver::slotProjectInFile(configFs(), prefs, cdSlot) &&
        (prefs.isKey(cdBlob)
            ? prefs.getType(cdBlob) != PT_BLOB
            : prefs.getType(slotStringKey(cdSlot)) != PT_STR)) {
      message = String("nvs value has invalid type: ") + key;
      return ProvisioningStorageState::Error;
    }
    value = readCandidate(prefs);
    if (!value.length()) {
      message = String("nvs value read failed or empty: ") + key;
      return ProvisioningStorageState::Error;
    }
    return ProvisioningStorageState::Present;
  }
  if (!prefs.isKey(key)) return ProvisioningStorageState::Absent;
  if (prefs.getType(key) != PT_STR) {
    message = String("nvs value has invalid type: ") + key;
    return ProvisioningStorageState::Error;
  }
  value = prefs.getString(key, "");
  if (!value.length()) {
    message = String("nvs value read failed or empty: ") + key;
    return ProvisioningStorageState::Error;
  }
  return ProvisioningStorageState::Present;
}

ProvisioningStorageState loadNvsConfigKeyStrict(const char* key,
                                                RuntimeConfig& config,
                                                bool& configParsed,
                                                String& message,
                                                bool allowLegacyDigestUpgrade = false) {
  configParsed = false;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) {
    message = "nvs unavailable";
    return ProvisioningStorageState::Error;
  }
  String json;
  ProvisioningStorageState state = readNvsString(prefs, key, json, message);
  prefs.end();
  if (state != ProvisioningStorageState::Present) return state;
  String originalJson = json;
  bool upgradedLegacyDigest =
      allowLegacyDigestUpgrade && upgradeLegacyNvsWiringDigest(json);
  configParsed = validateRuntimeConfigJsonStrict(json, config, message);
  if (configParsed && upgradedLegacyDigest) {
    if (!prefs.begin(NVS_NAMESPACE, false)) {
      configParsed = false;
      message = "legacy wiring digest upgrade could not open canonical storage";
      return ProvisioningStorageState::Error;
    }
    if (isKnownGoodKey(key)) writeKnownGood(prefs, json);
    else if (isCandidateKey(key)) writeCandidate(prefs, json);
    else prefs.putString(key, json);
    prefs.end();
    if (!prefs.begin(NVS_NAMESPACE, true)) {
      configParsed = false;
      message = "legacy wiring digest upgrade readback unavailable";
      return ProvisioningStorageState::Error;
    }
    String readback = isKnownGoodKey(key) ? readKnownGood(prefs)
                      : isCandidateKey(key) ? readCandidate(prefs)
                      : prefs.getString(key, "");
    prefs.end();
    if (readback != json) {
      configParsed = false;
      message = readback == originalJson
          ? "legacy wiring digest upgrade failed; original config remains intact"
          : "legacy wiring digest upgrade failed; canonical readback changed unexpectedly";
      return ProvisioningStorageState::Error;
    }
  }
  return ProvisioningStorageState::Present;
}

WiringCandidateState readCandidateState(Preferences& prefs) {
  uint8_t raw = prefs.getUChar(NVS_CANDIDATE_STATE_KEY, WIRING_CANDIDATE_NONE);
  return static_cast<WiringCandidateState>(raw);
}

bool writeCandidateState(Preferences& prefs, WiringCandidateState state) {
  return prefs.putUChar(NVS_CANDIDATE_STATE_KEY, static_cast<uint8_t>(state)) > 0;
}

bool candidateIdMatches(Preferences& prefs, const String& activationId) {
  return activationId.length() > 0 &&
         prefs.getString(NVS_CANDIDATE_ID_KEY, "") == activationId;
}

bool restorePreviousKnownGood(Preferences& prefs) {
  if (!prefs.getBool(NVS_PROMOTION_ARMED_KEY, false)) {
    return removePrevious(prefs);
  }
  if (!hasPrevious(prefs)) return false;
  uint8_t previous = readSlot(prefs, NVS_PREV_SLOT_KEY, NO_SLOT);
  bool restored = false;
  if (previous == NO_SLOT) {
    // There was no project before this one: the promoted slot must go.
    restored = !hasKnownGood(prefs) || removeKnownGood(prefs);
    if (restored) restored = prefs.putUChar(NVS_KG_SLOT_KEY, otherSlot(liveSlot(prefs))) > 0;
  } else {
    restored = liveSlot(prefs) == previous || prefs.putUChar(NVS_KG_SLOT_KEY, previous) > 0;
  }
  if (!restored) return false;
  bool disarmed = prefs.putBool(NVS_PROMOTION_ARMED_KEY, false) > 0 ||
                  !prefs.getBool(NVS_PROMOTION_ARMED_KEY, false);
  if (!disarmed) return false;
  removePrevious(prefs);
  return true;
}

bool finalizeCommittedPromotion(Preferences& prefs) {
  if (readCandidateState(prefs) != WIRING_CANDIDATE_NONE) return false;
  String knownGood = readKnownGood(prefs);
  String candidate = readCandidate(prefs);
  String candidateId = prefs.getString(NVS_CANDIDATE_ID_KEY, "");
  String confirmedId = prefs.getString(NVS_CONFIRMED_ID_KEY, "");
  bool rollbackResidue = (candidate.length() && knownGood != candidate) ||
                         (!candidate.length() && candidateId.length() &&
                          confirmedId.length() && confirmedId != candidateId);
  bool disarmed = prefs.putBool(NVS_PROMOTION_ARMED_KEY, false) > 0 ||
                  !prefs.getBool(NVS_PROMOTION_ARMED_KEY, false);
  if (!disarmed) return false;
  bool confirmationCleared = !rollbackResidue || !prefs.isKey(NVS_CONFIRMED_ID_KEY) ||
                             prefs.remove(NVS_CONFIRMED_ID_KEY);
  if (!confirmationCleared) return false;
  bool previousCleared = removePrevious(prefs);
  bool candidateCleared = removeCandidate(prefs);
  bool candidateIdCleared = !prefs.isKey(NVS_CANDIDATE_ID_KEY) ||
                            prefs.remove(NVS_CANDIDATE_ID_KEY);
  return previousCleared && candidateCleared && candidateIdCleared;
}

bool validateCandidateMetadataForBoot(Preferences& prefs, WiringCandidateState state,
                                      String& message) {
  if ((prefs.isKey(NVS_CANDIDATE_BLOB_KEY) && prefs.getType(NVS_CANDIDATE_BLOB_KEY) != PT_BLOB) ||
      (prefs.isKey(NVS_PREV_SLOT_KEY) && prefs.getType(NVS_PREV_SLOT_KEY) != PT_U8)) {
    message = "candidate metadata corrupt: invalid candidate blob type";
    return false;
  }
  for (const char* key : {NVS_CANDIDATE_CONFIG_KEY, NVS_CANDIDATE_ID_KEY,
                          NVS_CONFIRMED_ID_KEY, NVS_PREVIOUS_KNOWN_GOOD_KEY}) {
    if (prefs.isKey(key) && prefs.getType(key) != PT_STR) {
      message = "candidate metadata corrupt: invalid string metadata type";
      return false;
    }
  }
  if ((prefs.isKey(NVS_CANDIDATE_STATE_KEY) && prefs.getType(NVS_CANDIDATE_STATE_KEY) != PT_U8) ||
      (prefs.isKey(NVS_PROMOTION_ARMED_KEY) && prefs.getType(NVS_PROMOTION_ARMED_KEY) != PT_U8)) {
    message = "candidate metadata corrupt: invalid state metadata type";
    return false;
  }
  if (static_cast<uint8_t>(state) > WIRING_CANDIDATE_AWAITING_CONFIRMATION) {
    message = "candidate metadata corrupt: invalid state";
    return false;
  }
  bool armedKeyPresent = prefs.isKey(NVS_PROMOTION_ARMED_KEY);
  bool armed = prefs.getBool(NVS_PROMOTION_ARMED_KEY, false);
  bool journalPresent = hasPrevious(prefs);
  String knownGood = readKnownGood(prefs);
  String candidate = readCandidate(prefs);
  String candidateId = prefs.getString(NVS_CANDIDATE_ID_KEY, "");
  String confirmedId = prefs.getString(NVS_CONFIRMED_ID_KEY, "");

  if (state == WIRING_CANDIDATE_AWAITING_CONFIRMATION) {
    if (!armedKeyPresent || !candidate.length() || !candidateId.length() ||
        (armed && !journalPresent) || (!armed && knownGood == candidate)) {
      message = "candidate metadata corrupt: unsafe awaiting-confirmation tuple";
      return false;
    }
    return true;
  }
  if (state == WIRING_CANDIDATE_STAGED || state == WIRING_CANDIDATE_BOOTING) {
    if (!armedKeyPresent || armed || !candidate.length() || !candidateId.length()) {
      message = "candidate metadata corrupt: incomplete staged tuple";
      return false;
    }
    return true;
  }
  if (armed) {
    if (!journalPresent || !candidate.length() || !candidateId.length() ||
        confirmedId != candidateId || knownGood != candidate) {
      message = "candidate metadata corrupt: incomplete committed promotion";
      return false;
    }
  } else if (state == WIRING_CANDIDATE_NONE) {
    // A journal can remain after committed cleanup disarms, but rollback
    // removes its journal before marking NONE. Therefore a disarmed journal is
    // valid only with the complete, identity-bound committed tuple.
    if (journalPresent &&
        (!candidate.length() || !candidateId.length() ||
         confirmedId != candidateId || knownGood != candidate)) {
      message = "candidate metadata corrupt: inconsistent committed cleanup";
      return false;
    }
    if (candidate.length() && knownGood == candidate &&
        (!candidateId.length() || confirmedId != candidateId)) {
      message = "candidate metadata corrupt: inconsistent committed cleanup";
      return false;
    }
  }
  return true;
}

String makeActivationId() {
  char id[18];
  snprintf(id, sizeof(id), "%08lx%08lx",
           static_cast<unsigned long>(esp_random()),
           static_cast<unsigned long>(esp_random()));
  return String(id);
}

ProvisioningStorageState migrateLegacyKnownGood(String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs migration open failed";
    return ProvisioningStorageState::Error;
  }
  String knownGood;
  ProvisioningStorageState knownGoodState =
      readNvsString(prefs, NVS_KNOWN_GOOD_CONFIG_KEY, knownGood, message);
  if (knownGoodState == ProvisioningStorageState::Present) {
    prefs.end();
    return ProvisioningStorageState::Present;
  }
  if (knownGoodState == ProvisioningStorageState::Error) {
    prefs.end();
    return ProvisioningStorageState::Error;
  }
  String legacy;
  ProvisioningStorageState legacyState =
      readNvsString(prefs, NVS_LEGACY_CONFIG_KEY, legacy, message);
  if (legacyState == ProvisioningStorageState::Absent) {
    prefs.end();
    return ProvisioningStorageState::Absent;
  }
  if (legacyState == ProvisioningStorageState::Error) {
    prefs.end();
    return ProvisioningStorageState::Error;
  }
  writeKnownGood(prefs, legacy);
  prefs.end();
  if (!prefs.begin(NVS_NAMESPACE, true)) {
    message = "known-good migration readback unavailable; legacy config preserved";
    return ProvisioningStorageState::Error;
  }
  String canonicalReadback = readKnownGood(prefs);
  prefs.end();
  if (canonicalReadback != legacy) {
    message = "known-good migration failed; legacy config preserved";
    return ProvisioningStorageState::Error;
  }
  // Once the canonical copy has crossed a close/reopen boundary and matches
  // exactly, the old full-size key is no longer needed. Its removal is
  // best-effort because canonical known-good is already authoritative.
  if (prefs.begin(NVS_NAMESPACE, false)) {
    if (prefs.isKey(NVS_LEGACY_CONFIG_KEY)) {
      prefs.remove(NVS_LEGACY_CONFIG_KEY);
    }
    prefs.end();
  }
  return ProvisioningStorageState::Present;
}

ProvisioningStorageState inspectLegacyKnownGoodReadOnly(
    bool& useLegacyKey, String& message) {
  useLegacyKey = false;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) {
    message = "nvs read-only probation open failed";
    return ProvisioningStorageState::Error;
  }
  String value;
  ProvisioningStorageState state = readNvsString(
      prefs, NVS_KNOWN_GOOD_CONFIG_KEY, value, message);
  if (state == ProvisioningStorageState::Absent) {
    state = readNvsString(prefs, NVS_LEGACY_CONFIG_KEY, value, message);
    useLegacyKey = state == ProvisioningStorageState::Present;
  }
  prefs.end();
  return state;
}

const char* candidateStateLabel(WiringCandidateState state) {
  switch (state) {
    case WIRING_CANDIDATE_STAGED: return "staged";
    case WIRING_CANDIDATE_BOOTING: return "booting";
    case WIRING_CANDIDATE_AWAITING_CONFIRMATION: return "awaiting-confirmation";
    case WIRING_CANDIDATE_NONE:
      return "none";
    default: return "invalid";
  }
}

void overlayNvsWifi(RuntimeConfig& config) {
  // A kept network at boot means a USB Wi-Fi change never reached a proven
  // association (a power cycle or a failed join interrupted it). The card goes
  // back to the network it was known to work on rather than retrying credentials
  // that were never proven; the owner can repeat the change over USB.
  if (previousWifiCredentialsStashed()) {
    String restoreMessage;
    restorePreviousWifiCredentials(nullptr, restoreMessage);
  }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return;
  String json = prefs.getString(NVS_WIFI_KEY, "");
  prefs.end();
  if (!json.length()) return;
  JsonDocument doc;
  if (deserializeJson(doc, json)) return;
  config.wifi.ssid = String(doc["ssid"] | config.wifi.ssid.c_str());
  config.wifi.password = String(doc["password"] | config.wifi.password.c_str());
  config.wifi.hostname = String(doc["hostname"] | config.wifi.hostname.c_str());
  // Absent on cards saved by older firmware: those run the original handoff
  // once more, prove themselves, and resume directly from then on.
  config.wifi.proven = doc["proven"] | false;
  // Likewise absent on older cards, and stale if the router has since moved.
  // Either way the worst case is the pre-existing one — the SDK migrates the AP
  // during the join — and the next association writes the correct channel back.
  config.wifi.channel = lightweaver::normalizeWifiChannel(doc["channel"] | 0);
}

// An owner's explicit rename (POST /api/rename) persists under its own NVS
// key. Overlaying it on a project-less boot keeps the name across
// /api/clear-project, which erases the project JSON that normally carries
// piece.name. Never applied over a loaded project: the project's name wins.
void overlayNvsPieceName(RuntimeConfig& config) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return;
  String savedName = prefs.getString(NVS_PIECE_NAME_KEY, "");
  prefs.end();
  if (savedName.length()) config.pieceName = savedName;
}


void setRuntimeLoadTruth(RuntimeConfig& config,
                         RuntimeLoadResult& result,
                         bool configValid,
                         bool knownGoodProject,
                         bool corruptionDetected) {
  ProvisioningPhase phase = provisioningPhaseForLoad(
      configValid, knownGoodProject, corruptionDetected);
  config.configValid = configValid;
  config.knownGoodProject = knownGoodProject;
  config.runtimePhase = phase;
  result.configValid = configValid;
  result.knownGoodProject = knownGoodProject;
  result.runtimePhase = phase;
}
}

// Records that the currently saved credentials reached a station association,
// so a later boot resumes straight onto the network instead of re-running the
// first-join handoff that no browser is present to acknowledge.
//
// The channel the association landed on is recorded with them. It is free at
// this moment — the radio is sitting on it — and it is the only way the next
// boot can raise the setup hotspot on the right channel without scanning for
// it, which is exactly what parks the radio off-channel and knocks phones off.
// A zero channel means "unknown, leave whatever is stored alone"; the caller
// passes it when the association channel is not a plain 2.4GHz one.
//
// Called from the connectivity poll, so when to write is a decision, not an
// unconditional one — see planWifiProvenRecord for the reasoning.
bool markWifiCredentialsProven(RuntimeConfig& config, uint8_t channel) {
  lightweaver::WifiProvenRecord record = lightweaver::planWifiProvenRecord(
      config.wifi.ssid.length() > 0, config.wifi.proven, config.wifi.channel,
      channel);
  if (!record.persist) return false;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) return false;
  JsonDocument out;
  out["ssid"] = config.wifi.ssid;
  out["password"] = config.wifi.password;
  out["hostname"] = config.wifi.hostname;
  out["proven"] = true;
  out["channel"] = record.channel;
  String serialized;
  serializeJson(out, serialized);
  bool ok = prefs.putString(NVS_WIFI_KEY, serialized) == serialized.length();
  prefs.end();
  if (ok) {
    config.wifi.proven = true;
    config.wifi.channel = record.channel;
    // These credentials are now the card's proven network, so the network a
    // USB change replaced is no longer a fallback. Removing it also stops a
    // later boot from restoring it over the working one.
    discardPreviousWifiCredentials();
  }
  return ok;
}

void applyDefaultRuntimeConfig(RuntimeConfig& config) {
  resetConfig(config);
  config.source = SOURCE_DEFAULTS;
  config.mode = "factory-flash";
  config.pieceId = "";
  config.pieceName = "Lightweaver";
  config.projectRevision = 0;
  config.projectFingerprint = "";
  config.productionJobId = "";
  config.productionJobDigest = "";
  config.wiringRevision = 0;
  config.wiringDigest = "";
  config.startupLookId = "";
  config.shapeMapSha = "";
  config.shapeMapCount = 0;
  config.configDigest = "";
  config.ledType = "WS2812B";
  config.ledColorOrder = "";
  config.brightnessLimit = 0.0f;
  config.maxMilliamps = LW_FACTORY_BEACON_MAX_MILLIAMPS;
  config.outputCount = 0;
  config.lookCount = 0;
  config.zoneCount = 0;
}

void ensureDefaultZone(RuntimeConfig& config) {
  if (config.zoneCount > 0 || config.outputCount == 0) return;
  // Default zone: one zone "all" covering every pixel on every output.
  // This keeps single-strip cards behaving exactly as before; the multi-zone
  // capability only surfaces when someone splits or adds a second output.
  config.zoneCount = 1;
  ZoneConfig& z = config.zones[0];
  z.id = "all";
  z.label = "All";
  z.rangeCount = 1;
  z.ranges[0].start = 0;
  uint16_t total = 0;
  for (uint8_t i = 0; i < config.outputCount; i++) total += config.outputs[i].pixels;
  z.ranges[0].count = total;
  z.patternId = "aurora";
  z.brightness = 1.0f;
  z.speed = 1.0f;
  z.hueShift = 0;
  z.customHue = 32;
  z.customSaturation = 230;
  z.customBreathe = false;
  z.breatheLowerPct = 85;
  z.breatheUpperPct = 100;
  z.breatheCycleSeconds = 9;
  z.customDrift = false;
  z.blackout = false;
  config.syncZones = true;
}

RuntimeLoadResult loadRuntimeConfig(RuntimeConfig& config,
                                    RuntimeStorageAccessMode accessMode) {
  struct ActiveRecipeSyncGuard {
    RuntimeConfig& config;
    ~ActiveRecipeSyncGuard() { synchronizeNativeRecipes(config); }
  } recipeSync{config};
  String message;
  RuntimeLoadResult result;
  // Mount once at boot, before choosing a persisted source. Never unmount it:
  // an accepted sequence profile must keep its assets available for playback.
  bool sdMounted = mountRuntimeSd(message);

  const bool readOnlyProbation =
      accessMode == RuntimeStorageAccessMode::ReadOnlyProbation;
  bool useLegacyKnownGoodKey = false;
  // A pending application reads storage without repair or migration. Only a
  // valid application may make the existing boot-time canonical copy.
  ProvisioningStorageState migrationState = readOnlyProbation
      ? inspectLegacyKnownGoodReadOnly(useLegacyKnownGoodKey, message)
      : migrateLegacyKnownGood(message);
  if (provisioningStorageReadFailed(migrationState)) {
    applyDefaultRuntimeConfig(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.safeMode = true;
    result.source = SOURCE_DEFAULTS;
    setRuntimeLoadTruth(config, result, false, false, true);
    result.message = message + "; safe defaults loaded";
    return result;
  }

  WiringCandidateState state = WIRING_CANDIDATE_NONE;
  bool sdAutorunSuppressed = false;
  {
    Preferences prefs;
    if (!prefs.begin(NVS_NAMESPACE, true)) {
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = "nvs candidate state read failed; safe defaults loaded";
      return result;
    }
    state = readCandidateState(prefs);
    if (prefs.isKey(NVS_SD_AUTORUN_SUPPRESSED_KEY) &&
        prefs.getType(NVS_SD_AUTORUN_SUPPRESSED_KEY) != PT_U8) {
      prefs.end();
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = "sd autorun suppression state is invalid; safe defaults loaded";
      return result;
    }
    sdAutorunSuppressed = prefs.getBool(NVS_SD_AUTORUN_SUPPRESSED_KEY, false);
    if (!validateCandidateMetadataForBoot(prefs, state, message)) {
      prefs.end();
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = message + "; safe defaults loaded";
      return result;
    }
    prefs.end();
  }

  if (state == WIRING_CANDIDATE_NONE && !readOnlyProbation) {
    Preferences prefs;
    if (!prefs.begin(NVS_NAMESPACE, false)) {
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = "nvs committed cleanup open failed; safe defaults loaded";
      return result;
    }
    bool cleaned = finalizeCommittedPromotion(prefs);
    prefs.end();
    if (!cleaned) {
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = "candidate metadata corrupt: committed cleanup failed; safe defaults loaded";
      return result;
    }
  }

  if (readOnlyProbation && state != WIRING_CANDIDATE_NONE) {
    applyDefaultRuntimeConfig(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.safeMode = true;
    result.source = SOURCE_DEFAULTS;
    setRuntimeLoadTruth(config, result, false, false, true);
    result.message = "pending wiring transaction blocks firmware probation";
    return result;
  }

  if (state == WIRING_CANDIDATE_BOOTING) {
    bool candidateValid = false;
    ProvisioningStorageState candidateState = loadNvsConfigKeyStrict(
        NVS_CANDIDATE_CONFIG_KEY, config, candidateValid, message);
    if (provisioningStorageReadFailed(candidateState)) {
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = message + "; safe defaults loaded";
      return result;
    }
    if (candidateState == ProvisioningStorageState::Present && candidateValid) {
      Preferences prefs;
      bool marked = prefs.begin(NVS_NAMESPACE, false) &&
                    writeCandidateState(prefs, WIRING_CANDIDATE_AWAITING_CONFIRMATION);
      prefs.end();
      if (marked) {
        overlayNvsWifi(config);
        ensureDefaultZone(config);
        result.ok = true;
        result.source = SOURCE_NVS;
        result.bootedCandidate = true;
        setRuntimeLoadTruth(config, result, true, false, false);
        result.message = "candidate loaded for wiring probation";
        return result;
      }
      message = "candidate probation marker write failed";
    }
    String rollbackMessage;
    WiringSafetyStatus status = getRuntimeWiringSafetyStatus();
    if (!rollbackCandidateRuntimeConfig(status.activationId, rollbackMessage)) {
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = "candidate rollback failed; safe defaults loaded: " + rollbackMessage;
      return result;
    }
  } else if (state == WIRING_CANDIDATE_AWAITING_CONFIRMATION) {
    // A reset during probation is itself a failed trial. Persist rollback
    // before loading so this candidate can never arm again in a reboot loop.
    WiringSafetyStatus status = getRuntimeWiringSafetyStatus();
    if (!rollbackCandidateRuntimeConfig(status.activationId, message)) {
      applyDefaultRuntimeConfig(config);
      ensureDefaultZone(config);
      result.ok = true;
      result.safeMode = true;
      result.source = SOURCE_DEFAULTS;
      setRuntimeLoadTruth(config, result, false, false, true);
      result.message = "candidate rollback failed; safe defaults loaded: " + message;
      return result;
    }
  }

  // A removable project is authoritative only when it declares this exact
  // card. Candidate transactions above remain intentionally higher priority.
  if (!sdAutorunSuppressed && sdMounted && loadSdConfig(config, message, sdMounted)) {
    overlayNvsWifi(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.source = SOURCE_SD;
    setRuntimeLoadTruth(config, result, true, true, false);
    result.message = "exact-card SD project loaded";
    return result;
  }

  bool knownGoodValid = false;
  ProvisioningStorageState knownGoodState;
  if (!readOnlyProbation || !useLegacyKnownGoodKey) {
    knownGoodState = loadNvsConfigKeyStrict(
        NVS_KNOWN_GOOD_CONFIG_KEY, config, knownGoodValid, message,
        !readOnlyProbation);
  } else {
    knownGoodState = loadNvsConfigKeyStrict(
        NVS_LEGACY_CONFIG_KEY, config, knownGoodValid, message, false);
  }
  if (provisioningStorageReadFailed(knownGoodState)) {
    applyDefaultRuntimeConfig(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.safeMode = true;
    result.source = SOURCE_DEFAULTS;
    setRuntimeLoadTruth(config, result, false, false, true);
    result.message = message + "; safe defaults loaded";
    return result;
  }
  if (knownGoodState == ProvisioningStorageState::Present && knownGoodValid) {
    overlayNvsWifi(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.source = SOURCE_NVS;
    setRuntimeLoadTruth(config, result, true, true, false);
    result.message = "known-good config loaded";
    return result;
  }

  if (knownGoodState == ProvisioningStorageState::Present) {
    // A present-but-invalid canonical slot is corruption, not absence. Do not
    // silently boot SD or reconnect using saved WiFi: use compiled-safe wiring
    // and the setup AP so recovery remains local and deterministic.
    applyDefaultRuntimeConfig(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.safeMode = true;
    result.source = SOURCE_DEFAULTS;
    setRuntimeLoadTruth(config, result, false, false, true);
    result.message = String("malformed known-good; safe defaults loaded: ") + message;
    return result;
  }

  if (!provisioningMayFallBackToSd(migrationState, knownGoodState)) {
    applyDefaultRuntimeConfig(config);
    ensureDefaultZone(config);
    result.ok = true;
    result.safeMode = true;
    result.source = SOURCE_DEFAULTS;
    setRuntimeLoadTruth(config, result, false, false, true);
    result.message = "known-good storage changed during boot; safe defaults loaded";
    return result;
  }

  applyDefaultRuntimeConfig(config);
  overlayNvsWifi(config);
  overlayNvsPieceName(config);
  ensureDefaultZone(config);
  result.ok = true;
  result.source = SOURCE_DEFAULTS;
  setRuntimeLoadTruth(config, result, false, false, false);
  result.storageKnownBlank = true;
  result.message = "compiled defaults loaded";
  return result;
}

namespace {
constexpr const char* CLIENT_PLAYLIST_KEY = "clientPlaylist";
uint32_t clientPlaylistGeneration = 0;
void encodeClientPlaylist(const RuntimeConfig& cfg, JsonObject out) {
  out["enabled"] = cfg.playlist.enabled;
  out["fadeMs"] = cfg.playlist.fadeMs;
  JsonArray entries = out["entries"].to<JsonArray>();
  for (uint8_t i = 0; i < cfg.playlist.entryCount; ++i) {
    JsonObject e = entries.add<JsonObject>();
    e["patternId"] = cfg.playlist.entries[i].patternId;
    e["dwellSeconds"] = cfg.playlist.entries[i].dwellSeconds;
  }
}
bool parseClientPlaylist(JsonVariantConst value, const RuntimeConfig& cfg, PlaylistRecord& record) {
  return decodeClientPlaylist(value, record, [&cfg](const char* id) {
    for (uint8_t i = 0; i < cfg.lookCount; ++i) if (cfg.looks[i].id == id) return true;
    return false;
  });
}
void applyClientPlaylist(const PlaylistRecord& record, RuntimeConfig& cfg) {
  cfg.playlist.enabled = record.enabled;
  cfg.playlist.fadeMs = record.fadeMs;
  cfg.playlist.entryCount = record.entryCount;
  for (uint8_t i = 0; i < record.entryCount; ++i) {
    cfg.playlist.entries[i].patternId = record.entries[i].patternId;
    cfg.playlist.entries[i].dwellSeconds = record.entries[i].dwellSeconds;
  }
}
}
uint32_t currentClientPlaylistGeneration() { return clientPlaylistGeneration; }
String clientPlaylistJson(const RuntimeConfig& config) {
  JsonDocument doc(lwPsramJsonAllocator());
  encodeClientPlaylist(config, doc.to<JsonObject>());
  String json; serializeJson(doc, json); return json;
}
String clientPlaylistRevision(const RuntimeConfig& config) {
  return sha256Hex(config.configDigest + ":" + currentConfirmedInstallationId() + ":" + String(clientPlaylistGeneration) + ":" + clientPlaylistJson(config));
}
bool loadClientPlaylist(RuntimeConfig& config) {
  if (!config.knownGoodProject || config.configDigest.length() != 64) return false;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return false;
  String json = prefs.getString(CLIENT_PLAYLIST_KEY, ""); prefs.end();
  JsonDocument doc(lwPsramJsonAllocator());
  if (deserializeJson(doc, json) || doc["configDigest"].as<String>() != config.configDigest ||
      doc["installId"].as<String>() != currentConfirmedInstallationId()) return false;
  PlaylistRecord record;
  if (!parseClientPlaylist(doc["playlist"], config, record)) return false;
  clientPlaylistGeneration = doc["generation"] | 0U;
  applyClientPlaylist(record, config);
  return true;
}
bool saveClientPlaylist(JsonVariantConst playlist, RuntimeConfig& config, String& message) {
  PlaylistRecord record;
  if (!config.knownGoodProject || config.configDigest.length() != 64 ||
      !parseClientPlaylist(playlist, config, record)) {
    message = "invalid installed playlist"; return false;
  }
  JsonDocument doc(lwPsramJsonAllocator());
  doc["configDigest"] = config.configDigest;
  doc["installId"] = currentConfirmedInstallationId();
  doc["generation"] = clientPlaylistGeneration + 1U;
  encodePlaylistRecord(record, doc["playlist"].to<JsonObject>());
  String json; serializeJson(doc, json);
  if (json.length() > NVS_STRING_LIMIT) { message = "playlist exceeds storage limit"; return false; }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) { message = "playlist storage unavailable"; return false; }
  if (readCandidateState(prefs) != WIRING_CANDIDATE_NONE) {
    prefs.end(); message = "wiring transaction is active"; return false;
  }
  if (!clientRecordLeavesProjectRoom(prefs, CLIENT_PLAYLIST_KEY, json.length())) {
    prefs.end(); message = "playlist would leave no room to save the project; runtime unchanged"; return false;
  }
  bool written = prefs.putString(CLIENT_PLAYLIST_KEY, json) == json.length();
  prefs.end();
  if (!written || !prefs.begin(NVS_NAMESPACE, true)) {
    message = "playlist write could not be verified; runtime unchanged"; return false;
  }
  const bool verified = prefs.getString(CLIENT_PLAYLIST_KEY, "") == json;
  prefs.end();
  if (!verified) { message = "playlist readback failed; runtime unchanged"; return false; }
  ++clientPlaylistGeneration;
  applyClientPlaylist(record, config);
  return true;
}

namespace {
constexpr const char* CLIENT_PATTERN_KEY = "clientPatterns";
constexpr const char* LOOK_TUNING_KEY = "lookTuningV1";
LookTuning savedLookTunings[LW_MAX_LOOKS];
uint32_t lookTuningRevisions[LW_MAX_LOOKS];
uint32_t clientPatternGeneration = 0;
ClientPatternOverride clientPatternOverrides[LW_MAX_LOOKS];
ClientPatternOverride activeClientPatternOverrides;
ClientPatternBase activeClientPatternBase[LW_MAX_ZONES];
}
uint32_t currentClientPatternGeneration() { return clientPatternGeneration; }
int installedClientPatternIndex(const RuntimeConfig& config, const String& patternId) {
  if (!config.knownGoodProject) return -1;
  for (uint8_t i = 0; i < config.lookCount; ++i) if (config.looks[i].id == patternId) return i;
  return -1;
}
String clientPatternRevision(const RuntimeConfig& config, const String& patternId) {
  return sha256Hex(config.configDigest + ":" + currentConfirmedInstallationId() + ":" +
      String(clientPatternGeneration) + ":" + patternId);
}
void writeClientPatternOverrides(const RuntimeConfig& config, const String& patternId, JsonObject out) {
  const int index = installedClientPatternIndex(config, patternId);
  if (index >= 0) encodeClientPattern(clientPatternOverrides[index], out);
}
void removeActiveClientPatternOverrides(RuntimeConfig& config) {
  for (uint8_t i = 0; i < config.zoneCount; ++i)
    removeClientPatternFromZone(activeClientPatternOverrides, activeClientPatternBase[i], config.zones[i]);
  activeClientPatternOverrides = ClientPatternOverride();
}
void applyClientPatternOverrides(RuntimeConfig& config, const String& patternId, bool captureBase) {
  const int index = installedClientPatternIndex(config, patternId);
  if (captureBase) {
    for (uint8_t i = 0; i < config.zoneCount; ++i) {
      activeClientPatternBase[i].brightness = config.zones[i].brightness;
      activeClientPatternBase[i].speed = config.zones[i].speed;
      activeClientPatternBase[i].hueShift = config.zones[i].hueShift;
    }
  }
  activeClientPatternOverrides = index >= 0 ? clientPatternOverrides[index] : ClientPatternOverride();
  for (uint8_t i = 0; i < config.zoneCount; ++i)
    applyClientPatternToZone(activeClientPatternOverrides, config.zones[i]);
}
bool loadClientPatterns(const RuntimeConfig& config) {
  clientPatternGeneration = 0;
  activeClientPatternOverrides = ClientPatternOverride();
  for (auto& entry : clientPatternOverrides) entry = ClientPatternOverride();
  if (!config.knownGoodProject || config.configDigest.length() != 64) return false;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return false;
  const String json = prefs.getString(CLIENT_PATTERN_KEY, ""); prefs.end();
  JsonDocument doc(lwPsramJsonAllocator());
  if (deserializeJson(doc, json) || doc["configDigest"].as<String>() != config.configDigest ||
      doc["installId"].as<String>() != currentConfirmedInstallationId() ||
      !doc["generation"].is<uint32_t>() || !doc["entries"].is<JsonArrayConst>()) return false;
  ClientPatternOverride candidate[LW_MAX_LOOKS];
  for (JsonArrayConst row : doc["entries"].as<JsonArrayConst>()) {
    if (row.isNull() || row.size() != 2 || !row[0].is<const char*>()) return false;
    const int index = installedClientPatternIndex(config, row[0].as<String>());
    if (index < 0 || candidate[index].fields || !patchClientPattern(row[1], candidate[index])) return false;
  }
  for (uint8_t i = 0; i < LW_MAX_LOOKS; ++i) clientPatternOverrides[i] = candidate[i];
  clientPatternGeneration = doc["generation"].as<uint32_t>();
  return true;
}
bool saveClientPattern(RuntimeConfig& config, const String& patternId, JsonVariantConst changes, String& message) {
  const int index = installedClientPatternIndex(config, patternId);
  if (index < 0 || config.configDigest.length() != 64 || clientPatternGeneration == UINT32_MAX) {
    message = "installed pattern unavailable"; return false;
  }
  ClientPatternOverride candidate = clientPatternOverrides[index];
  if (!patchClientPattern(changes, candidate)) { message = "invalid pattern controls"; return false; }
  JsonDocument doc(lwPsramJsonAllocator());
  doc["configDigest"] = config.configDigest;
  doc["installId"] = currentConfirmedInstallationId();
  doc["generation"] = clientPatternGeneration + 1U;
  JsonArray entries = doc["entries"].to<JsonArray>();
  for (uint8_t i = 0; i < config.lookCount; ++i) {
    const auto& entry = i == index ? candidate : clientPatternOverrides[i];
    if (!entry.fields) continue;
    JsonArray row = entries.add<JsonArray>();
    row.add(config.looks[i].id);
    encodeClientPattern(entry, row.add<JsonObject>());
  }
  String json; serializeJson(doc, json);
  if (json.length() > NVS_STRING_LIMIT) { message = "saved pattern controls exceed storage limit"; return false; }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) { message = "pattern storage unavailable"; return false; }
  if (readCandidateState(prefs) != WIRING_CANDIDATE_NONE) {
    prefs.end(); message = "wiring transaction is active"; return false;
  }
  if (!clientRecordLeavesProjectRoom(prefs, CLIENT_PATTERN_KEY, json.length())) {
    prefs.end(); message = "saved pattern controls would leave no room to save the project; runtime unchanged"; return false;
  }
  const bool written = prefs.putString(CLIENT_PATTERN_KEY, json) == json.length(); prefs.end();
  if (!written || !prefs.begin(NVS_NAMESPACE, true)) {
    message = "pattern write could not be verified; runtime unchanged"; return false;
  }
  const bool verified = prefs.getString(CLIENT_PATTERN_KEY, "") == json; prefs.end();
  if (!verified) { message = "pattern readback failed; runtime unchanged"; return false; }
  clientPatternOverrides[index] = candidate;
  ++clientPatternGeneration;
  // Apply only this patch to the preview; other unsaved live knobs stay put.
  // Keep the baseline captured on pattern entry so this save cannot bleed
  // into the next plain pattern, which normally carries live zone controls.
  activeClientPatternOverrides = candidate;
  ClientPatternOverride patch;
  patchClientPattern(changes, patch);
  for (uint8_t i = 0; i < config.zoneCount; ++i)
    applyClientPatternToZone(patch, config.zones[i]);
  return true;
}

// The file store's room never promises more than the generated contract's
// config file capacity, and the reserve the project repository's quota holds
// for the slot files covers the worst moment: both slots and a temp copy at
// full size, each rounded up to whole blocks, plus the margin.
static_assert(LW_PROJECT_CONFIG_FILE_RESERVE_BYTES >=
                  3u * (((LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES +
                          lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES - 1) /
                         lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES) *
                        lightweaver::CONFIG_FILE_BLOCK_BYTES) +
                      lightweaver::CONFIG_FILE_MARGIN_BYTES,
              "the filesystem reserve must hold two full-size slot files and a temp copy");
static_assert(LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES >= NVS_STRING_LIMIT,
              "a file-backed project can never be smaller than the NVS one it replaces");

namespace {
// Which backing a project save would use right now.
lightweaver::ConfigStoreMode runtimeConfigStoreModeNow() {
  if (configFs()) return lightweaver::ConfigStoreMode::File;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return lightweaver::ConfigStoreMode::Nvs;
  const lightweaver::ConfigStoreMode mode = currentConfigStoreMode(prefs);
  prefs.end();
  return mode;
}

size_t configFileRoomNow() {
  size_t total = 0;
  size_t used = 0;
  lightweaverConfigFilesystemUsage(total, used);
  return lightweaver::configFileRoomBytes(total, used, LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES);
}

// The project bytes a save may send right now, measured fresh. File store:
// the room the filesystem has (at most 65,536). NVS: the per-string limit, as
// before 1.4.0; NVS room itself is reported by limits.configStorageBytes and
// enforced by the blob write and its readback, which answer with the room.
// Unavailable: nothing, so the save is refused before anything is touched.
size_t runtimeConfigSaveLimitBytes(lightweaver::ConfigStoreMode mode) {
  switch (mode) {
    case lightweaver::ConfigStoreMode::File: return configFileRoomNow();
    case lightweaver::ConfigStoreMode::Nvs: return NVS_STRING_LIMIT;
    case lightweaver::ConfigStoreMode::Unavailable:
    default: return 0;
  }
}
}

const char* runtimeConfigStoreName() {
  return lightweaver::configStoreModeName(runtimeConfigStoreModeNow());
}

// What limits.configStorageBytes reports: the largest project a save can take
// right now, never more. NVS: on a healthy card this is NVS_STRING_LIMIT,
// because saved looks and the playlist are refused before they grow into that
// room. File store: the filesystem's room for a temp copy, at most 65,536.
// Measuring the filesystem walks it, so a status poll re-measures at most once
// every ten seconds (as recordedMediaFreeBytes does); a save always measures
// fresh, so a stale report can only make a save fail with the real number.
size_t runtimeConfigStorageLimitBytes() {
  const lightweaver::ConfigStoreMode mode = runtimeConfigStoreModeNow();
  if (mode == lightweaver::ConfigStoreMode::Nvs) {
    return lightweaver::projectRoomBytes(nvsFreeEntries(), NVS_STRING_LIMIT);
  }
  if (mode != lightweaver::ConfigStoreMode::File) return 0;
  static uint32_t measuredAt = 0;
  static size_t room = 0;
  static bool measured = false;
  if (!measured || millis() - measuredAt > 10000U) {
    room = configFileRoomNow();
    measuredAt = millis();
    measured = true;
  }
  return room;
}

// The "config too large" refusal shared by save and staging. Returns true
// when the JSON may proceed.
static bool runtimeConfigFitsStorage(const String& json, String& message, const char* advice) {
  const lightweaver::ConfigStoreMode mode = runtimeConfigStoreModeNow();
  if (mode == lightweaver::ConfigStoreMode::Unavailable) {
    message = "project file store unavailable; previous project and runtime unchanged";
    return false;
  }
  const size_t limit = runtimeConfigSaveLimitBytes(mode);
  if (json.length() <= limit) return true;
  message = String("config too large for card storage (") + json.length() +
            " bytes, max " + limit + ")" + advice;
  return false;
}

bool patchLookTuning(JsonVariantConst value, LookTuning& tuning) {
  JsonObjectConst patch = value.as<JsonObjectConst>();
  if (patch.isNull() || patch.size() == 0 || patch.size() > 3) return false;
  LookTuning next = tuning;
  for (JsonPairConst field : patch) {
    const char* key = field.key().c_str();
    JsonVariantConst val = field.value();
    if (strcmp(key, "hueOffset") == 0) {
      if (!val.is<int>() || !lookHueOffsetValid(val.as<int>())) return false;
      next.hueOffset = val.as<int>();
      continue;
    }
    const bool brightness = strcmp(key, "brightnessScale") == 0;
    if ((!brightness && strcmp(key, "speedScale") != 0) || !val.is<float>()) return false;
    const float num = val.as<float>();
    if (!(brightness ? lookBrightnessScaleValid(num) : lookSpeedScaleValid(num))) return false;
    if (brightness) next.brightnessScale = num;
    else next.speedScale = num;
  }
  tuning = next;
  return true;
}

void encodeLookTuning(const LookTuning& tuning, JsonObject out) {
  out["brightnessScale"] = tuning.brightnessScale;
  out["speedScale"] = tuning.speedScale;
  out["hueOffset"] = tuning.hueOffset;
}

void loadSavedLookTuning(const RuntimeConfig& config) {
  for (uint8_t i = 0; i < LW_MAX_LOOKS; ++i) {
    savedLookTunings[i] = LookTuning{};
    lookTuningRevisions[i] = 0;
  }
  if (!config.knownGoodProject || config.configDigest.length() != 64) return;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return;
  const String json = prefs.getString(LOOK_TUNING_KEY, "");
  prefs.end();
  JsonDocument doc(lwPsramJsonAllocator());
  if (deserializeJson(doc, json) || doc["configDigest"].as<String>() != config.configDigest ||
      doc["installId"].as<String>() != currentConfirmedInstallationId() ||
      !doc["entries"].is<JsonArrayConst>()) return;
  LookTuning candidate[LW_MAX_LOOKS];
  uint32_t revisions[LW_MAX_LOOKS] = {};
  for (JsonArrayConst row : doc["entries"].as<JsonArrayConst>()) {
    // Indices are stable for this exact config digest and confirmed installation.
    // A compact row keeps a fully tuned 32-look bank within the NVS budget.
    if (row.size() != 5 || !row[0].is<uint8_t>() || !row[1].is<uint32_t>()) return;
    const auto i = row[0].as<uint8_t>();
    const auto revision = row[1].as<uint32_t>();
    if (i >= config.lookCount || i >= LW_MAX_LOOKS || revisions[i] || !revision ||
        !row[2].is<float>() || !row[3].is<float>() || !row[4].is<int>()) return;
    const float brightness = row[2].as<float>();
    const float speed = row[3].as<float>();
    const int hue = row[4].as<int>();
    if (!lookBrightnessScaleValid(brightness) || !lookSpeedScaleValid(speed) ||
        !lookHueOffsetValid(hue)) return;
    candidate[i] = LookTuning{brightness, speed, static_cast<int16_t>(hue)};
    revisions[i] = revision;
  }
  for (uint8_t i = 0; i < LW_MAX_LOOKS; ++i) {
    savedLookTunings[i] = candidate[i];
    lookTuningRevisions[i] = revisions[i];
  }
}

LookTuning savedLookTuning(const RuntimeConfig& config, const String& patternId) {
  const int i = installedClientPatternIndex(config, patternId);
  return i < 0 ? LookTuning{} : savedLookTunings[i];
}

String savedLookTuningRevision(const RuntimeConfig& config, const String& patternId) {
  const int i = installedClientPatternIndex(config, patternId);
  if (i < 0) return "";
  return sha256Hex(config.configDigest + ":" + currentConfirmedInstallationId() +
      ":look-tuning:" + patternId + ":" + String(lookTuningRevisions[i]));
}

bool saveLookTuning(const RuntimeConfig& config, const String& patternId,
                    const LookTuning& tuning, String& message) {
  const int index = installedClientPatternIndex(config, patternId);
  if (index < 0 || config.configDigest.length() != 64 || lookTuningRevisions[index] == UINT32_MAX) {
    message = "installed look unavailable";
    return false;
  }
  JsonDocument doc;
  doc["configDigest"] = config.configDigest;
  doc["installId"] = currentConfirmedInstallationId();
  JsonArray entries = doc["entries"].to<JsonArray>();
  for (uint8_t i = 0; i < config.lookCount; ++i) {
    const bool changed = i == index;
    const uint32_t revision = lookTuningRevisions[i] + (changed ? 1U : 0U);
    if (!revision) continue;
    JsonArray row = entries.add<JsonArray>();
    const auto& entry = changed ? tuning : savedLookTunings[i];
    row.add(i);
    row.add(revision);
    row.add(entry.brightnessScale);
    row.add(entry.speedScale);
    row.add(entry.hueOffset);
  }
  String json;
  serializeJson(doc, json);
  if (json.length() > NVS_STRING_LIMIT) { message = "saved tuning exceeds storage limit"; return false; }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) { message = "tuning storage unavailable"; return false; }
  if (readCandidateState(prefs) != WIRING_CANDIDATE_NONE) {
    prefs.end();
    message = "wiring transaction is active";
    return false;
  }
  const bool written = prefs.putString(LOOK_TUNING_KEY, json) == json.length();
  prefs.end();
  if (!written || !prefs.begin(NVS_NAMESPACE, true)) {
    message = "tuning write could not be verified";
    return false;
  }
  const bool verified = prefs.getString(LOOK_TUNING_KEY, "") == json;
  prefs.end();
  if (!verified) { message = "tuning readback failed"; return false; }
  savedLookTunings[index] = tuning;
  ++lookTuningRevisions[index];
  return true;
}

bool saveRuntimeConfigJson(const String& json, RuntimeConfig& config, String& message) {
  // Reject an over-limit project up front, before any deserialize or heap
  // allocation, with an actionable error naming the real room.
  if (!runtimeConfigFitsStorage(json, message, " — remove some looks or zones")) {
    return false;
  }
  RuntimeConfig* parsed = new (std::nothrow) RuntimeConfig();
  if (!parsed) {
    message = "runtime config allocation failed";
    return false;
  }
  if (!validateRuntimeConfigJsonStrict(json, *parsed, message)) {
    delete parsed;
    return false;
  }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    delete parsed;
    message = "nvs write open failed";
    return false;
  }
  if (readCandidateState(prefs) != WIRING_CANDIDATE_NONE) {
    prefs.end();
    delete parsed;
    message = "wiring transaction is active; confirm or roll back before saving";
    return false;
  }
  if (!finalizeCommittedPromotion(prefs)) {
    prefs.end();
    delete parsed;
    message = "prior promotion cleanup failed";
    return false;
  }
  // Fence replay of the prior activation before replacing its acknowledged
  // config. A power cut may lose idempotent replay, but can never make an old
  // activation acknowledge a newer same-wiring save.
  bool confirmationCleared = !prefs.isKey(NVS_CONFIRMED_ID_KEY) ||
                             prefs.remove(NVS_CONFIRMED_ID_KEY);
  if (!confirmationCleared) {
    prefs.end();
    delete parsed;
    message = "prior confirmation fence failed";
    return false;
  }

  String previousCanonical = readKnownGood(prefs);

  // NVS strings occupy page-sized entry runs and updates are append-first.
  // Keeping a second full config beside knownGoodConfig can leave no page for
  // the next canonical update even when the replacement is well below the
  // per-string limit. Drop only the downgrade copy while the old canonical
  // config is still intact, then close/reopen to commit that crash boundary
  // before the next allocation can reclaim stale entries. WiFi and every
  // canonical/project key remain untouched.
  bool legacySpaceReclaimed = !prefs.isKey(NVS_LEGACY_CONFIG_KEY) ||
                              (prefs.remove(NVS_LEGACY_CONFIG_KEY) &&
                               !prefs.isKey(NVS_LEGACY_CONFIG_KEY));
  prefs.end();
  if (!legacySpaceReclaimed) {
    delete parsed;
    message = "nvs duplicate cleanup failed before install";
    return false;
  }
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    delete parsed;
    message = "nvs canonical write reopen failed";
    return false;
  }
  if (previousCanonical != json) {
    writeKnownGood(prefs, json);
  }
  prefs.end();
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    delete parsed;
    message = "nvs canonical readback reopen failed; runtime unchanged";
    return false;
  }
  String canonicalReadback = readKnownGood(prefs);
  bool committed = canonicalReadback == json;
  bool cleanupOk = true;
  if (committed) {
    cleanupOk = writeCandidateState(prefs, WIRING_CANDIDATE_NONE) && cleanupOk;
    cleanupOk = (removeCandidate(prefs)) && cleanupOk;
    cleanupOk = (!prefs.isKey(NVS_CANDIDATE_ID_KEY) ||
                 prefs.remove(NVS_CANDIDATE_ID_KEY)) && cleanupOk;
    cleanupOk = (!prefs.isKey(NVS_SD_AUTORUN_SUPPRESSED_KEY) ||
                 prefs.remove(NVS_SD_AUTORUN_SUPPRESSED_KEY)) && cleanupOk;
  }
  prefs.end();
  if (!committed) {
    delete parsed;
    message = canonicalReadback == previousCanonical
        ? String("nvs write failed; previous project remains intact and runtime unchanged (project is ") +
              json.length() + " bytes, card storage has room for " +
              runtimeConfigStorageLimitBytes() + ")"
        : String("nvs write failed; canonical readback changed unexpectedly and runtime unchanged");
    return false;
  }
  WifiConfig preservedWifi = config.wifi;
  WifiRuntimeState preservedWifiRuntime = config.wifiRuntime;
  WifiTransport preservedTransport = config.activeTransport;
  String preservedIp = config.activeIp;
  String preservedHostname = config.activeHostname;
  config = *parsed;
  delete parsed;
  config.wifi = preservedWifi;
  config.wifiRuntime = preservedWifiRuntime;
  config.activeTransport = preservedTransport;
  config.activeIp = preservedIp;
  config.activeHostname = preservedHostname;
  config.configValid = true;
  config.knownGoodProject = true;
  config.runtimePhase = ProvisioningPhase::Ready;
  synchronizeNativeRecipes(config);
  // A newly saved project — even a re-save of the same project at a bumped
  // revision — invalidates any live-tweak record: liveLookRecordMatchesProject
  // would already reject it on the next boot (revision no longer matches),
  // but clearing it here means a stale record never lingers on flash.
  clearPersistedLiveLookRecord();
  Preferences clientPrefs;
  if (clientPrefs.begin(NVS_NAMESPACE, false)) { clientPrefs.remove(CLIENT_PLAYLIST_KEY); clientPrefs.remove(CLIENT_PATTERN_KEY); clientPrefs.remove(LOOK_TUNING_KEY); clientPrefs.end(); }
  clientPlaylistGeneration = 0;
  clientPatternGeneration = 0;
  activeClientPatternOverrides = ClientPatternOverride();
  for (auto& entry : clientPatternOverrides) entry = ClientPatternOverride();
  message = cleanupOk
      ? "saved to internal flash"
      : "saved to internal flash; cleanup warning: legacy recovery metadata may need service";
  return true;
}

bool suppressSdProjectAutorunAfterFactoryReset(String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs reset marker open failed";
    return false;
  }
  bool suppressed = prefs.putBool(NVS_SD_AUTORUN_SUPPRESSED_KEY, true) > 0;
  prefs.end();
  message = suppressed
      ? "sd project autorun suppressed until the next installed project"
      : "nvs reset marker write failed";
  return suppressed;
}

// Non-destructive escape from a bench/temporary project: erase the saved
// project, wiring transaction, discovery, and recovery state while KEEPING
// WiFi credentials (NVS_WIFI_KEY), the owner's rename (NVS_PIECE_NAME_KEY),
// and the SD autorun suppression marker — none of those keys are named here,
// so this function cannot erase them. Bootable markers are removed before the
// project bytes: a power cut mid-clear leaves either the old consistent state
// or a plain factory boot, never a candidate tuple with no config behind it.
bool clearRuntimeProjectStorage(String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs clear-project open failed";
    return false;
  }
  // A project saved as a file cannot be cleared while the filesystem is not
  // mounted; refuse before any key is touched rather than half-clear.
  if (currentConfigStoreMode(prefs) == lightweaver::ConfigStoreMode::Unavailable) {
    prefs.end();
    message = "clear-project could not reach the project file store; nothing was cleared";
    return false;
  }
  bool ok = true;
  const char* orderedKeys[] = {
    NVS_CANDIDATE_STATE_KEY,
    NVS_PROMOTION_ARMED_KEY,
    NVS_DISCOVERY_ACTIVE_KEY,
    NVS_DISCOVERY_BATCH_KEY,
    NVS_RECOVERY_PENDING_KEY,
    NVS_CONFIRMED_ID_KEY,
    NVS_CANDIDATE_ID_KEY,
    NVS_CANDIDATE_CONFIG_KEY,
    NVS_CANDIDATE_BLOB_KEY,
    NVS_PREVIOUS_KNOWN_GOOD_KEY,
    NVS_KG_SLOT_KEY,
    NVS_CD_SLOT_KEY,
    NVS_PREV_SLOT_KEY,
    NVS_LEGACY_CONFIG_KEY,
    NVS_KNOWN_GOOD_CONFIG_KEY,
    NVS_KNOWN_GOOD_BLOB_KEY,
    // A cleared project cannot leave a live-tweak record behind: nothing
    // installed after this could ever match its project id/revision, but an
    // orphaned key is still bytes on flash for no reason.
    NVS_LIVE_LOOK_KEY,
  };
  for (const char* key : orderedKeys) {
    if (prefs.isKey(key) && !prefs.remove(key)) ok = false;
  }
  // The project bytes themselves go last, after every bootable marker above.
  // Both slots: with the pointers gone, slot 0 is the live one, and a slot 1
  // file left behind would come back as the project after a later promotion.
  fs::FS* files = configFs();
  forgetSlotFileStates();
  if (files && !lightweaver::removeAllConfigSlotFiles(*files)) ok = false;
  bool projectGone = !hasKnownGood(prefs) &&
                     !hasCandidateConfig(prefs) &&
                     !(files && (lightweaver::configSlotFileExists(*files, 0) ||
                                 lightweaver::configSlotFileExists(*files, 1)));
  prefs.end();
  if (!ok || !projectGone) {
    message = "clear-project could not remove all project keys";
    return false;
  }
  message = "project cleared; wifi and piece name preserved";
  return true;
}

bool clearRuntimeConfigFiles(String& message) {
  fs::FS* files = configFs();
  if (!files) {
    Preferences prefs;
    const bool savedAsFile = prefs.begin(NVS_NAMESPACE, true) &&
                             prefs.isKey(lightweaver::CONFIG_FILE_MARKER_KEY);
    prefs.end();
    if (savedAsFile) {
      message = "project file store unavailable; the project file could not be removed";
      return false;
    }
    message = "no project file store mounted; nothing to remove";
    return true;
  }
  forgetSlotFileStates();
  if (!lightweaver::removeAllConfigSlotFiles(*files)) {
    message = "project file removal failed";
    return false;
  }
  message = "project files removed";
  return true;
}

// ---- Live-look resume record NVS persistence ----
// See LiveLookRecord in LightweaverStorage.h for the data model and its
// Arduino-free encode/decode/match functions. This is only the flash I/O.

bool persistLiveLookRecord(const LiveLookRecord& record, String& message) {
  char buffer[LW_LIVE_LOOK_RECORD_MAX_BYTES];
  size_t written = encodeLiveLookRecord(record, buffer, sizeof(buffer));
  if (written == 0) {
    // Cannot happen with LW_LIVE_LOOK_MAX_ZONES zones at LW_LIVE_LOOK_ID_BYTES
    // each (see test_live_look's worst-case-fits assertion), but a record
    // this function cannot safely encode must never be written half-formed.
    message = "live-look record too large to persist";
    return false;
  }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs live-look write open failed";
    return false;
  }
  if (!clientRecordLeavesProjectRoom(prefs, NVS_LIVE_LOOK_KEY, written)) {
    prefs.end();
    message = "live tweaks would leave no room to save the project";
    return false;
  }
  bool ok = prefs.putString(NVS_LIVE_LOOK_KEY, buffer) > 0;
  prefs.end();
  message = ok ? "live tweaks saved" : "nvs live-look write failed";
  return ok;
}

bool loadPersistedLiveLookRecord(LiveLookRecord& outRecord) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return false;
  if (!prefs.isKey(NVS_LIVE_LOOK_KEY)) {
    prefs.end();
    return false;
  }
  String json = prefs.getString(NVS_LIVE_LOOK_KEY, "");
  prefs.end();
  if (json.length() == 0) return false;
  return decodeLiveLookRecord(json.c_str(), json.length(), outRecord);
}

void clearPersistedLiveLookRecord() {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) return;
  if (prefs.isKey(NVS_LIVE_LOOK_KEY)) prefs.remove(NVS_LIVE_LOOK_KEY);
  prefs.end();
}

String currentConfirmedInstallationId() {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return String("");
  String id = prefs.getString(NVS_CONFIRMED_ID_KEY, "");
  prefs.end();
  return id;
}

bool stageRuntimeConfigJson(const String& json, String& activationId, String& message) {
  if (!runtimeConfigFitsStorage(json, message, "")) {
    return false;
  }
  RuntimeConfig* parsed = new (std::nothrow) RuntimeConfig();
  if (!parsed) {
    message = "runtime config allocation failed";
    return false;
  }
  bool valid = validateRuntimeConfigJsonStrict(json, *parsed, message);
  delete parsed;
  if (!valid) return false;

  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  WiringCandidateState priorState = readCandidateState(prefs);
  if (!validateCandidateMetadataForBoot(prefs, priorState, message)) {
    prefs.end();
    return false;
  }
  if (priorState != WIRING_CANDIDATE_NONE) {
    prefs.end();
    message = "wiring transaction is active; confirm or roll back before staging another candidate";
    return false;
  }
  if (!finalizeCommittedPromotion(prefs)) {
    prefs.end();
    message = "prior promotion cleanup failed";
    return false;
  }
  // Legacy firmware mirrored every full project under `config`. The canonical
  // project remains bootable while this redundant copy is retired, giving NVS
  // room to allocate and exactly verify the candidate.
  bool legacySpaceReclaimed = !prefs.isKey(NVS_LEGACY_CONFIG_KEY) ||
                              (prefs.remove(NVS_LEGACY_CONFIG_KEY) &&
                               !prefs.isKey(NVS_LEGACY_CONFIG_KEY));
  prefs.end();
  if (!legacySpaceReclaimed) {
    message = "nvs duplicate cleanup failed before candidate staging";
    return false;
  }
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs candidate write reopen failed";
    return false;
  }
  activationId = makeActivationId();
  writeCandidate(prefs, json);
  prefs.end();
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs candidate readback reopen failed";
    return false;
  }
  bool stored = readCandidate(prefs) == json;
  bool idStored = stored && prefs.putString(NVS_CANDIDATE_ID_KEY, activationId) == activationId.length();
  bool confirmationCleared = idStored &&
    (!prefs.isKey(NVS_CONFIRMED_ID_KEY) || prefs.remove(NVS_CONFIRMED_ID_KEY));
  bool marked = confirmationCleared && writeCandidateState(prefs, WIRING_CANDIDATE_STAGED);
  if (!marked) {
    removeCandidate(prefs);
    prefs.remove(NVS_CANDIDATE_ID_KEY);
    writeCandidateState(prefs, WIRING_CANDIDATE_NONE);
  }
  prefs.end();
  message = marked ? "wiring candidate staged" : "candidate storage failed";
  return marked;
}

bool activateStagedRuntimeConfig(const String& activationId, String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  String candidate = readCandidate(prefs);
  WiringCandidateState state = readCandidateState(prefs);
  if (!candidate.length() || state != WIRING_CANDIDATE_STAGED ||
      !candidateIdMatches(prefs, activationId)) {
    prefs.end();
    message = "no staged wiring candidate";
    return false;
  }
  // Candidate boot owns the LED controllers. Clear discovery before arming it
  // so the following reboot can never register both topologies.
  bool discoveryCleared = prefs.putBool(NVS_DISCOVERY_ACTIVE_KEY, false) > 0;
  bool ok = discoveryCleared && writeCandidateState(prefs, WIRING_CANDIDATE_BOOTING);
  prefs.end();
  message = ok ? "candidate ready to boot" : "candidate activation failed";
  return ok;
}

bool confirmCandidateRuntimeConfig(const String& activationId, String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  WiringCandidateState state = readCandidateState(prefs);
  if (!validateCandidateMetadataForBoot(prefs, state, message)) {
    prefs.end();
    return false;
  }
  String candidate = readCandidate(prefs);
  if (state == WIRING_CANDIDATE_NONE &&
      activationId.length() > 0 &&
      prefs.getString(NVS_CONFIRMED_ID_KEY, "") == activationId) {
    bool cleaned = finalizeCommittedPromotion(prefs);
    prefs.end();
    message = cleaned ? "candidate already confirmed as known-good" : "candidate confirmed; cleanup failed";
    return cleaned;
  }
  if (state != WIRING_CANDIDATE_AWAITING_CONFIRMATION || !candidate.length() ||
      !candidateIdMatches(prefs, activationId)) {
    prefs.end();
    message = "no candidate awaiting confirmation";
    return false;
  }
  bool legacySpaceReclaimed = !prefs.isKey(NVS_LEGACY_CONFIG_KEY) ||
                              (prefs.remove(NVS_LEGACY_CONFIG_KEY) &&
                               !prefs.isKey(NVS_LEGACY_CONFIG_KEY));
  if (!legacySpaceReclaimed) {
    prefs.end();
    message = "nvs duplicate cleanup failed before candidate confirmation";
    return false;
  }
  bool journaled = writePreviousSlot(prefs, hasKnownGood(prefs) ? liveSlot(prefs) : NO_SLOT);
  bool armed = journaled && prefs.putBool(NVS_PROMOTION_ARMED_KEY, true) > 0;
  const uint8_t promotedSlot = candidateSlot(prefs);
  bool promoted = armed && promotedSlot != NO_SLOT &&
                  prefs.putUChar(NVS_KG_SLOT_KEY, promotedSlot) > 0 &&
                  readKnownGood(prefs) == candidate;
  bool confirmed = promoted && prefs.putString(NVS_CONFIRMED_ID_KEY, activationId) == activationId.length();
  promoted = confirmed && writeCandidateState(prefs, WIRING_CANDIDATE_NONE);
  if (promoted) {
    bool suppressionCleared = !prefs.isKey(NVS_SD_AUTORUN_SUPPRESSED_KEY) ||
                              prefs.remove(NVS_SD_AUTORUN_SUPPRESSED_KEY);
    promoted = suppressionCleared && finalizeCommittedPromotion(prefs);
  } else {
    restorePreviousKnownGood(prefs);
    prefs.remove(NVS_CONFIRMED_ID_KEY);
  }
  prefs.end();
  message = promoted ? "candidate confirmed as known-good" : "candidate confirmation failed";
  return promoted;
}

bool rollbackCandidateRuntimeConfig(const String& activationId, String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs rollback open failed";
    return false;
  }
  if (!candidateIdMatches(prefs, activationId)) {
    prefs.end();
    message = "candidate activation id mismatch";
    return false;
  }
  WiringCandidateState state = readCandidateState(prefs);
  if (!validateCandidateMetadataForBoot(prefs, state, message)) {
    prefs.end();
    return false;
  }
  if (!restorePreviousKnownGood(prefs)) {
    prefs.end();
    message = "prior known-good restoration failed";
    return false;
  }
  // Clear the bootable marker first. A power loss after this write can leave
  // stale candidate bytes, but those bytes can no longer be selected at boot.
  bool safe = writeCandidateState(prefs, WIRING_CANDIDATE_NONE);
  if (safe) {
    prefs.remove(NVS_CONFIRMED_ID_KEY);
    removeCandidate(prefs);
    prefs.remove(NVS_CANDIDATE_ID_KEY);
  }
  prefs.end();
  message = safe ? "candidate rolled back" : "candidate rollback failed";
  return safe;
}

WiringSafetyStatus getRuntimeWiringSafetyStatus() {
  WiringSafetyStatus status;
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return status;
  status.candidateState = readCandidateState(prefs);
  status.hasKnownGood = hasKnownGood(prefs) && slotJsonNonEmpty(prefs, liveSlot(prefs));
  status.hasCandidate = hasCandidateConfig(prefs) && slotJsonNonEmpty(prefs, candidateSlot(prefs));
  if (status.hasCandidate) status.activationId = prefs.getString(NVS_CANDIDATE_ID_KEY, "");
  status.bootedCandidate = status.candidateState == WIRING_CANDIDATE_AWAITING_CONFIRMATION;
  status.discoveryActive = prefs.getBool(NVS_DISCOVERY_ACTIVE_KEY, false);
  status.discoveryBatchIndex = prefs.getUChar(NVS_DISCOVERY_BATCH_KEY, 0);
  prefs.end();
  return status;
}

String runtimeWiringSafetyStatusJson() {
  WiringSafetyStatus status = getRuntimeWiringSafetyStatus();
  JsonDocument doc(lwPsramJsonAllocator());
  doc["app"] = "Lightweaver";
  doc["ok"] = true;
  doc["candidateState"] = candidateStateLabel(status.candidateState);
  doc["state"] = candidateStateLabel(status.candidateState);
  if (status.hasCandidate) doc["activationId"] = status.activationId;
  doc["hasKnownGood"] = status.hasKnownGood;
  doc["hasCandidate"] = status.hasCandidate;
  doc["bootedCandidate"] = status.bootedCandidate;
  doc["discoveryActive"] = status.discoveryActive;
  if (status.discoveryActive) doc["discoveryBatchIndex"] = status.discoveryBatchIndex;
  doc["probationMs"] = LW_WIRING_PROBATION_MS;
  if (status.hasCandidate && status.activationId.length()) {
    Preferences prefs;
    if (prefs.begin(NVS_NAMESPACE, true)) {
      String candidate = readCandidate(prefs);
      prefs.end();
      JsonDocument candidateDoc(lwPsramJsonAllocator());
      if (candidate.length() && !deserializeJson(candidateDoc, candidate)) {
        doc["cardId"] = runtimeCardId();
        doc["firmwareVersion"] = LW_FIRMWARE_VERSION;
        doc["buildId"] = LW_BUILD_ID;
        doc["buildNumber"] = LW_BUILD_NUMBER;
        doc["projectRevision"] = candidateDoc["projectRevision"] | 0U;
        doc["projectFingerprint"] = String(candidateDoc["projectFingerprint"] | "");
        doc["productionJobId"] = String(candidateDoc["productionJobId"] | "");
        doc["productionJobDigest"] = String(candidateDoc["productionJobDigest"] | "");
        doc["wiringRevision"] = candidateDoc["wiringRevision"] | 0U;
        doc["wiringDigest"] = String(candidateDoc["wiringDigest"] | "");
        doc["ledType"] = String(candidateDoc["led"]["type"] | "WS2812B");
        doc["colorOrder"] = String(candidateDoc["led"]["colorOrder"] | "");
        doc["maxMilliamps"] = candidateDoc["led"]["maxMilliamps"] | LW_DEFAULT_MAX_MILLIAMPS;
        JsonArray candidateOutputs = doc["candidateOutputs"].to<JsonArray>();
        for (JsonVariant outputValue : candidateDoc["led"]["outputs"].as<JsonArray>()) {
          JsonObject source = outputValue.as<JsonObject>();
          JsonObject target = candidateOutputs.add<JsonObject>();
          target["id"] = source["id"];
          target["pin"] = source["pin"];
          target["pixels"] = source["pixels"];
          target["segments"] = source["segments"];
        }
      }
    }
  }
  String out;
  serializeJson(doc, out);
  return out;
}

bool runtimeConfigJsonChangesWiring(const String& json, const RuntimeConfig& current,
                                    bool& changes, String& message) {
  changes = false;
  RuntimeConfig* parsed = new (std::nothrow) RuntimeConfig();
  if (!parsed) {
    message = "runtime config allocation failed";
    return false;
  }
  bool valid = validateRuntimeConfigJsonStrict(json, *parsed, message);
  if (!valid) {
    delete parsed;
    return false;
  }
  // A card with no outputs is exempt: report no wiring change so the caller
  // takes the ordinary save-and-restart path. The candidate/probation dance
  // exists to protect a KNOWN-GOOD layout from a bad rewire, and a card that
  // has never held a layout has nothing to protect. Staging a first config
  // would instead strand the card forever — activation demands commandReady,
  // and a zero-output card never reaches it (the factory beacon owns the
  // render loop), so the owner could not light a strip to escape.
  if (current.outputCount == 0) {
    delete parsed;
    message = "first wiring applied directly";
    return true;
  }
  // A rewire is a data wire that moved: a different number of outputs, a
  // different GPIO for an output, or a different chipset. Those can leave a
  // strip dark or driven with the wrong signal, and only a light check on the
  // real strips can prove them, so they are staged.
  //
  // Everything else is how the pixels on already-proven wires are named and
  // ordered, and saves directly then restarts, like a length change:
  //   - direction (capability directionSavesDirectly): a flipped run changes
  //     which end a pattern starts from.
  //   - segment count and segment ids (capability segmentsSaveDirectly): a
  //     cut, a join, or strips reordered along one wire. The light check
  //     paints each OUTPUT green with a blue first and red last LED, so it
  //     cannot show a changed order or a cut inside one wire; staging these
  //     asked the owner to confirm something the test never displayed, and an
  //     unconfirmed test quietly restored the old order.
  //   - output ids on the same GPIO: a name, not a wire.
  //   - the current ceiling (capability powerSavesDirectly) and pixel counts.
  // Revision and digest follow those, so they are not a trigger on their own.
  changes = parsed->outputCount != current.outputCount;
  changes = changes || parsed->ledType != current.ledType;
  for (uint8_t i = 0; !changes && i < parsed->outputCount; i++) {
    changes = parsed->outputs[i].pin != current.outputs[i].pin;
  }
  delete parsed;
  message = changes ? "physical wiring changed" : "physical wiring unchanged";
  return true;
}

bool setRuntimeWiringDiscoveryBatch(uint8_t batchIndex, String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs discovery open failed";
    return false;
  }
  bool batchStored = prefs.putUChar(NVS_DISCOVERY_BATCH_KEY, batchIndex) > 0;
  bool activeStored = batchStored && prefs.putBool(NVS_DISCOVERY_ACTIVE_KEY, true) > 0;
  if (!activeStored) prefs.putBool(NVS_DISCOVERY_ACTIVE_KEY, false);
  prefs.end();
  message = activeStored ? "discovery batch ready to boot" : "discovery state write failed";
  return activeStored;
}

bool clearRuntimeWiringDiscovery(String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs discovery open failed";
    return false;
  }
  // Clear the boot marker first. The remembered batch is inert without it.
  bool cleared = prefs.putBool(NVS_DISCOVERY_ACTIVE_KEY, false) > 0;
  prefs.end();
  message = cleared ? "discovery stopped" : "discovery state clear failed";
  return cleared;
}

bool armRuntimeRecoveryAfterRestart(String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs recovery open failed";
    return false;
  }
  bool armed = prefs.putBool(NVS_RECOVERY_PENDING_KEY, true) > 0;
  prefs.end();
  message = armed ? "recovery armed for restart" : "recovery intent write failed";
  return armed;
}

bool runtimeRecoveryAfterRestartPending() {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return false;
  bool pending = prefs.getBool(NVS_RECOVERY_PENDING_KEY, false);
  prefs.end();
  return pending;
}

bool clearRuntimeRecoveryAfterRestart(String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs recovery open failed";
    return false;
  }
  bool cleared = prefs.putBool(NVS_RECOVERY_PENDING_KEY, false) > 0;
  prefs.end();
  message = cleared ? "recovery intent completed" : "recovery intent clear failed";
  return cleared;
}

bool saveWifiConfigJson(const String& json, RuntimeConfig& config, String& message) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, json);
  if (err) {
    message = String("json parse failed: ") + err.c_str();
    return false;
  }
  if (!doc.is<JsonObject>()) {
    message = "wifi json must be an object";
    return false;
  }
  JsonObject wifiObject = doc.as<JsonObject>();
  for (const char* option : {"reuseSaved", "clearPassword"}) {
    if (!doc[option].isUnbound() && !doc[option].is<bool>()) {
      message = String(option) + " must be a boolean";
      return false;
    }
  }
  if (doc["reuseSaved"] | false) {
    if (!config.wifi.ssid.length()) {
      message = "no saved network; enter WiFi details";
      return false;
    }
    if (!doc["ssid"].isUnbound() || !doc["password"].isUnbound() ||
        !doc["hostname"].isUnbound() || (doc["clearPassword"] | false)) {
      message = "reuseSaved cannot also change WiFi details";
      return false;
    }
    message = "using saved WiFi credentials";
    return true; // Reconnect only: no NVS write, no secret in the response.
  }
  if (!doc["ssid"].is<const char*>()) {
    message = "wifi ssid must be a string";
    return false;
  }
  JsonVariantConst passwordValue = wifiObject["password"];
  if (!passwordValue.isUnbound() &&
      !passwordValue.is<const char*>()) {
    message = "wifi password must be a string";
    return false;
  }
  JsonVariantConst hostnameValue = wifiObject["hostname"];
  if (!hostnameValue.isUnbound() &&
      !hostnameValue.is<const char*>()) {
    message = "wifi hostname must be a string";
    return false;
  }
  WifiConfig candidate;
  candidate.ssid = doc["ssid"].as<const char*>();
  candidate.password = doc["password"].is<const char*>()
      ? String(doc["password"].as<const char*>()) : String();
  if (doc["clearPassword"] | false) candidate.password = String();
  const bool sameNetwork = candidate.ssid == config.wifi.ssid;
  if (preserveSavedWifiPassword(sameNetwork, config.wifi.password.length() > 0,
                               candidate.password.length() > 0,
                               doc["clearPassword"] | false)) {
    candidate.password = config.wifi.password;
  }
  candidate.hostname = doc["hostname"].is<const char*>()
      ? String(doc["hostname"].as<const char*>())
      : sameNetwork ? config.wifi.hostname : String("lightweaver");
  if (candidate.ssid.length() == 0 || candidate.ssid.length() > 32) {
    message = "wifi ssid must be 1..32 bytes";
    return false;
  }
  if (candidate.password.length() > 63) {
    message = "wifi password must be at most 63 bytes";
    return false;
  }
  if (candidate.hostname.length() == 0 || candidate.hostname.length() > 32) {
    message = "wifi hostname must be 1..32 bytes";
    return false;
  }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  JsonDocument out;
  out["ssid"] = candidate.ssid;
  out["password"] = candidate.password;
  out["hostname"] = candidate.hostname;
  // Freshly submitted credentials are unproven until they reach a station
  // association, so this join runs the full acknowledged handoff. The stored
  // channel goes with them: it described the previous network and would aim the
  // setup hotspot at the wrong channel for this one. This join has the setup
  // page's own scan results to work from instead, and writes the real channel
  // back once it associates.
  out["proven"] = false;
  out["channel"] = 0;
  String serialized;
  serializeJson(out, serialized);
  bool ok = prefs.putString(NVS_WIFI_KEY, serialized) == serialized.length();
  prefs.end();
  if (!ok) {
    message = "nvs write failed";
    return false;
  }
  config.wifi = candidate;
  message = "wifi credentials saved";
  return true;
}

// ---- USB Wi-Fi change: previous credentials fallback ----
// A Wi-Fi change over USB on a card that already works writes the NEW
// credentials over NVS_WIFI_KEY, so the old ones must live somewhere else until
// the new ones are proven. Order matters for power loss: the previous slot is
// written BEFORE the wifi key changes, and removed only AFTER it is restored,
// so every interruption leaves a state the boot path can finish (see
// restorePreviousWifiCredentials). Only NVS_WIFI_KEY and NVS_WIFI_PREVIOUS_KEY
// are ever touched; no project, look, playlist, output or wiring key is named.

bool previousWifiCredentialsStashed() {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) return false;
  bool stashed = prefs.isKey(NVS_WIFI_PREVIOUS_KEY);
  prefs.end();
  return stashed;
}

bool stashPreviousWifiCredentials(const RuntimeConfig& config, String& message) {
  if (!lightweaver::wifiFallbackWorthKeeping(config.wifi.ssid.length() > 0, config.wifi.proven)) {
    message = "no proven network to keep";
    return false;
  }
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  JsonDocument out;
  out["ssid"] = config.wifi.ssid;
  out["password"] = config.wifi.password;
  out["hostname"] = config.wifi.hostname;
  out["channel"] = config.wifi.channel;
  String serialized;
  serializeJson(out, serialized);
  bool ok = prefs.putString(NVS_WIFI_PREVIOUS_KEY, serialized) == serialized.length();
  prefs.end();
  for (size_t i = 0; i < serialized.length(); i++) serialized[i] = 0;
  message = ok ? "previous wifi kept" : "previous wifi keep failed";
  return ok;
}

bool discardPreviousWifiCredentials() {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) return false;
  bool gone = !prefs.isKey(NVS_WIFI_PREVIOUS_KEY) || prefs.remove(NVS_WIFI_PREVIOUS_KEY);
  prefs.end();
  return gone;
}

// Puts the kept credentials back as the saved, PROVEN network and drops the
// slot. Idempotent: if power is lost after the wifi key is rewritten but before
// the slot is removed, the next call writes the same bytes again. A slot that
// cannot be read is removed rather than retried forever. `config` may be null at
// boot, where the normal overlay reads the restored key straight after.
bool restorePreviousWifiCredentials(RuntimeConfig* config, String& message) {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  if (!prefs.isKey(NVS_WIFI_PREVIOUS_KEY)) {
    prefs.end();
    message = "no previous wifi kept";
    return false;
  }
  String json = prefs.getString(NVS_WIFI_PREVIOUS_KEY, "");
  JsonDocument doc;
  bool valid = !deserializeJson(doc, json) && doc.is<JsonObject>() &&
      doc["ssid"].is<const char*>() && doc["password"].is<const char*>();
  WifiConfig previous;
  if (valid) {
    previous.ssid = doc["ssid"].as<const char*>();
    previous.password = doc["password"].as<const char*>();
    previous.hostname = doc["hostname"].is<const char*>()
        ? String(doc["hostname"].as<const char*>()) : String("lightweaver");
    previous.channel = lightweaver::normalizeWifiChannel(doc["channel"] | 0);
    valid = previous.ssid.length() >= 1 && previous.ssid.length() <= 32 &&
        previous.password.length() <= 63 &&
        previous.hostname.length() >= 1 && previous.hostname.length() <= 32;
  }
  for (size_t i = 0; i < json.length(); i++) json[i] = 0;
  if (!valid) {
    prefs.remove(NVS_WIFI_PREVIOUS_KEY);
    prefs.end();
    message = "kept wifi unreadable; discarded";
    return false;
  }
  JsonDocument out;
  out["ssid"] = previous.ssid;
  out["password"] = previous.password;
  out["hostname"] = previous.hostname;
  out["proven"] = true;
  out["channel"] = previous.channel;
  String serialized;
  serializeJson(out, serialized);
  bool ok = prefs.putString(NVS_WIFI_KEY, serialized) == serialized.length();
  for (size_t i = 0; i < serialized.length(); i++) serialized[i] = 0;
  if (ok) ok = prefs.remove(NVS_WIFI_PREVIOUS_KEY);
  prefs.end();
  if (!ok) {
    message = "previous wifi restore failed";
    return false;
  }
  if (config) {
    previous.proven = true;
    config->wifi = previous;
  }
  message = "previous wifi restored";
  return true;
}

// ---- Card name ----
// Its own NVS key, never part of a project or the piece name. Read once and
// cached; the cache is only updated after the flash write succeeded.
static String cardNameCache;
static bool cardNameLoaded = false;

String runtimeCardName() {
  if (!cardNameLoaded) {
    Preferences prefs;
    if (!prefs.begin(NVS_NAMESPACE, true)) return String();
    String stored = prefs.getString(NVS_CARD_NAME_KEY, "");
    prefs.end();
    size_t start = 0, length = 0;
    // A stored value that no longer validates is treated as no name.
    if (lightweaver::validateCardName(stored.c_str(), stored.length(), start, length) !=
        lightweaver::CardNameResult::ok || start != 0 || length != stored.length()) {
      stored = String();
    }
    cardNameCache = stored;
    cardNameLoaded = true;
  }
  return cardNameCache;
}

bool runtimeSetCardName(const String& requested, String& message) {
  size_t start = 0, length = 0;
  lightweaver::CardNameResult checked =
      lightweaver::validateCardName(requested.c_str(), requested.length(), start, length);
  if (checked == lightweaver::CardNameResult::tooLong) {
    message = "card name must be at most 32 bytes";
    return false;
  }
  if (checked != lightweaver::CardNameResult::ok) {
    message = "card name must be printable text";
    return false;
  }
  String name;
  for (size_t i = 0; i < length; i++) name += requested.c_str()[start + i];
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    message = "nvs write open failed";
    return false;
  }
  bool ok = true;
  if (!name.length()) {
    ok = !prefs.isKey(NVS_CARD_NAME_KEY) || prefs.remove(NVS_CARD_NAME_KEY);
  } else {
    ok = prefs.putString(NVS_CARD_NAME_KEY, name) == name.length();
  }
  prefs.end();
  if (!ok) {
    message = "card name write failed";
    return false;
  }
  cardNameCache = name;
  cardNameLoaded = true;
  message = name.length() ? "card name saved" : "card name cleared";
  return true;
}

String runtimeStatusJson(const RuntimeConfig& config, ErrorCode errorCode, uint16_t totalPixels, uint8_t currentLookIndex) {
  (void)currentLookIndex;  // Retained in the public signature for compatibility.
  JsonDocument doc(lwPsramJsonAllocator());
  doc["app"] = "Lightweaver";
  char cardId[16] = {};
  snprintf(cardId, sizeof(cardId), "lw-%012llx",
           static_cast<unsigned long long>(ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL));
  doc["cardId"] = cardId;
  doc["firmwareVersion"] = LW_FIRMWARE_VERSION;
  doc["buildId"] = LW_BUILD_ID;
  doc["buildNumber"] = LW_BUILD_NUMBER;
  writeBoardHardwareHints(doc);
  doc["bootId"] = runtimeBootId();
  doc["uptimeMs"] = millis();
  doc["provisioningContractVersion"] = LW_PROVISIONING_CONTRACT_VERSION;
  doc["runtimePhase"] = runtimeProvisioningPhase();
  doc["commandReady"] = runtimeCommandReady();
  doc["firmwareUpdateReady"] = runtimeFirmwareUpdateReady();
  // The exact reason the project repository is (or isn't) usable — set once
  // at boot by LightweaverProjectRepository::begin(). This is why a healthy
  // card can still report firmwareUpdateReady: false: storageReadable feeds
  // firmwareUpdateReady() and this message says what storageReadable found.
  doc["projectRepositoryMessage"] = lightweaverProjectRepository().lastMessage();
  // Local playback admission, reported separately so a caller can tell
  // "busy reassociating" apart from "cannot drive the lights".
  doc["playbackReady"] = runtimePlaybackReady();
  doc["outputReady"] = runtimeOutputReady();
  doc["projectOutputReady"] = runtimeProjectOutputReady();
  doc["outputDriverReady"] = runtimeOutputDriverReady();
  doc["pixelCapacity"]["schemaLimit"] = LW_MAX_PIXELS;
  doc["pixelCapacity"]["allocatedBoot"] = runtimeAllocatedPixelCapacity();
  doc["pixelCapacity"]["candidateRollback"] = true;
  doc["outputInitialization"]["ok"] = runtimeOutputDriverReady();
  doc["outputInitialization"]["code"] = runtimeOutputInitializationCode();
  doc["outputInitialization"]["message"] = runtimeOutputInitializationMessage();
  doc["configValid"] = config.configValid;
  doc["knownGoodProject"] = config.knownGoodProject;
  // True only when a persisted live-tweak record (owner brightness/hue/scene
  // changes made from this page, previously lost at power-cycle) matched this
  // boot's project and was applied on top of the installed look's defaults.
  doc["resumedLiveLook"] = false;
  // True while the card is running Find-my-strips scaffolding rather than a
  // project the owner chose — Studio reads this to say "unfinished setup"
  // instead of presenting the bench project as commissioned.
  doc["provisionalSetup"] = config.provisionalProject;
  // Same claim and same spelling as /api/firmware-info: a card that booted safe
  // defaults over a project it still holds must not read as factory-empty.
  doc["safeMode"] = runtimeSafeModeActive();
  doc["configSchemaVersion"] = LW_CONFIG_SCHEMA_VERSION;
  doc["capabilitiesVersion"] = LW_CAPABILITIES_VERSION;
  writeOutputTopologyCapabilities(doc["capabilities"]["outputTopology"].to<JsonObject>());
  doc["capabilities"]["clientPlaylist"]["version"] = 1;
  doc["capabilities"]["clientPattern"]["version"] = 1;
  doc["capabilities"]["lookTuning"]["version"] = 1;
  doc["capabilities"]["kaleidoscopeReflectionPoints"] =
      LW_KALEIDOSCOPE_REFLECTION_POINTS_VERSION;
  doc["capabilities"]["crashRecorder"] = 1;
  lightweaverCrashReportSummary(doc["crash"].to<JsonObject>());
  doc["lastCrash"] = serialized(lightweaverCrashLastCrashJson());
  doc["capabilities"]["ownerNoTouch"] = LW_OWNER_NO_TOUCH_VERSION;
  doc["capabilities"]["exactWrites"]["version"] = lightweaver::kExactWriteProtocolVersion;
  doc["capabilities"]["symmetrySides"] = LW_SYMMETRY_SIDES_VERSION;
  doc["capabilities"]["layerArrangements"] = LW_LAYER_ARRANGEMENTS_VERSION;
  doc["capabilities"]["lookZoneSets"] = LW_LOOK_ZONE_SETS_VERSION;
  doc["capabilities"]["frameReadback"] = LW_FRAME_READBACK_VERSION;
  doc["capabilities"]["configFileStore"] = lightweaver::kConfigFileStoreVersion;
  doc["capabilities"]["shapePatterns"] = LW_SHAPE_PATTERNS_VERSION;
  doc["capabilities"]["soundLevels"] = LW_SOUND_LEVELS_VERSION;
  doc["capabilities"]["cardMic"] = LW_CARD_MIC_VERSION;
  doc["capabilities"]["cardName"] = lightweaver::kCardNameVersion;
  doc["capabilities"]["cardNameBridge"] = lightweaver::kCardNameBridgeVersion;
  doc["capabilities"]["powerSavesDirectly"] = 1;
  doc["capabilities"]["directionSavesDirectly"] = 1;
  doc["capabilities"]["segmentsSaveDirectly"] = 1;
  doc["cardName"] = runtimeCardName();
  doc["capabilities"]["warmFade"] = 1;
  lightweaverReportRecordedMedia(doc["capabilities"].as<JsonObject>());
  doc["capabilities"]["firmwareUpdate"]["version"] = LW_FIRMWARE_UPDATE_VERSION;
  doc["capabilities"]["firmwareUpdate"]["network"] = true;
  doc["capabilities"]["firmwareUpdate"]["softwareGrant"] = true;
  JsonDocument updateStatus(lwPsramJsonAllocator());
  if (!deserializeJson(updateStatus, runtimeFirmwareUpdateStatusJson())) {
    doc["firmwareUpdate"] = updateStatus.as<JsonObject>();
  }
  doc["ok"] = errorCode == ERROR_NONE;
  doc["errorCode"] = uint8_t(errorCode);
  doc["mode"] = config.mode;
  doc["source"] = config.source == SOURCE_SD ? "sd" : config.source == SOURCE_NVS ? "internal-flash" : "defaults";
  doc["runtimeSource"] = config.source == SOURCE_SD ? "sd" : config.source == SOURCE_NVS ? "internal-flash" : "defaults";
  doc["projectId"] = config.pieceId;
  // "none" = the project names no position table, "ready" = loaded, else
  // "missing" (shape looks then play a calm 1D drift).
  doc["shapeMap"] = lightweaver::shapeMapStatusName(
      lightweaver::shapeMapStatusFor(config.shapeMapSha.c_str()));
  doc["shapeRenderMicros"] = lightweaver::shapeMapState().renderMicros;
  doc["mic"] = lightweaverMicStatusName();
  doc["soundSource"] = lightweaver::soundLevels().sourceName(millis());
  doc["resetReason"] = static_cast<uint8_t>(esp_reset_reason());
  doc["projectRevision"] = config.projectRevision;
  doc["projectFingerprint"] = config.projectFingerprint;
  doc["productionJobId"] = config.productionJobId;
  doc["productionJobDigest"] = config.productionJobDigest;
  uint32_t remainingProbationMs = runtimeWiringProbationRemainingMs();
  doc["wiringProbation"]["active"] = remainingProbationMs > 0;
  doc["wiringProbation"]["remainingMs"] = remainingProbationMs;
  doc["limits"]["pixels"] = LW_MAX_PIXELS;
  doc["limits"]["outputs"] = LW_MAX_OUTPUTS;
  doc["limits"]["looks"] = LW_MAX_LOOKS;
  doc["limits"]["zones"] = LW_MAX_ZONES;
  doc["limits"]["zoneSets"] = LW_MAX_ZONE_SETS;
  // Which arrangement is playing: 0 = zones[], k = zoneSets[k-1].
  doc["zoneSet"] = runtimeActiveZoneSet();
  doc["limits"]["rangesPerZone"] = LW_MAX_RANGES_PER_ZONE;
  doc["limits"]["configStorageBytes"] = runtimeConfigStorageLimitBytes();
  doc["limits"]["configStore"] = runtimeConfigStoreName();
  serializeKaleidoscopeMappings(
      doc["kaleidoscopeMappings"].to<JsonArray>(), config);
  lightweaver::writeNativeRecipeCapabilities(
      doc["recipeCapabilities"].to<JsonObject>(), LW_FIRMWARE_VERSION, LW_BUILD_ID);
  doc["piece"]["name"] = config.pieceName;
  doc["led"]["pixels"] = totalPixels;
  doc["led"]["type"] = config.ledType;
  doc["led"]["colorOrder"] = config.ledColorOrder;
  doc["led"]["outputGammaEnabled"] = config.outputColor.gammaEnabled;
  doc["led"]["outputGammaValue"] = config.outputColor.gammaValue;
  doc["led"]["calibration"]["red"] = config.outputColor.red;
  doc["led"]["calibration"]["green"] = config.outputColor.green;
  doc["led"]["calibration"]["blue"] = config.outputColor.blue;
  doc["led"]["maxMilliamps"] = config.maxMilliamps;
  doc["led"]["estimatedFullWhiteMilliamps"] = lightweaverFullWhiteMilliamps(totalPixels);
  doc["led"]["limitedFullWhiteMilliamps"] =
      lightweaverLimitedMilliamps(totalPixels, config.maxMilliamps);
  doc["wiringRevision"] = config.wiringRevision;
  doc["wiringDigest"] = config.wiringDigest;
  String currentPatternId = runtimeCurrentPatternId();
  int currentPatternIndex = -1;
  for (uint8_t i = 0; i < config.lookCount; i++) {
    if (config.looks[i].id == currentPatternId) {
      currentPatternIndex = i;
      break;
    }
  }
  doc["currentLookIndex"] = currentPatternIndex;
  doc["currentLookId"] = currentPatternId;
  doc["currentPatternId"] = currentPatternId;
  doc["piece"]["hostname"] = config.activeHostname;
  JsonArray outputArray = doc["outputs"].to<JsonArray>();
  for (uint8_t i = 0; i < config.outputCount; i++) {
    JsonObject output = outputArray.add<JsonObject>();
    output["id"] = config.outputs[i].id;
    output["pin"] = config.outputs[i].pin;
    output["pixels"] = config.outputs[i].pixels;
    output["gpio"] = config.outputs[i].pin;
    output["count"] = config.outputs[i].pixels;
    JsonArray segments = output["segments"].to<JsonArray>();
    for (uint8_t segmentIndex = 0; segmentIndex < config.outputs[i].segmentCount; segmentIndex++) {
      const OutputSegmentConfig& source = config.outputs[i].segments[segmentIndex];
      JsonObject segment = segments.add<JsonObject>();
      segment["id"] = source.id;
      segment["count"] = source.count;
      segment["direction"] = source.reversed ? "reverse" : "forward";
    }
  }
  // Applied LED output diagnostics — the bench acceptance fixture reads these
  // from GET /api/status before/after every source change (deployment
  // checklist, output-correctness fixture). Same contract as firmware-info.
  JsonObject lwOutput = doc["lwOutput"].to<JsonObject>();
  lwOutput["contract"] = 1;
  lwOutput["sourceClass"] = runtimeOutputSourceClass();
  lwOutput["requestedBrightnessByte"] = runtimeOutputRequestedBrightnessByte();
  lwOutput["brightnessByte"] = runtimeOutputBrightnessByte();
  lwOutput["brightnessScale"] = runtimeOutputBrightnessScale();
  lwOutput["powerLimited"] = runtimeOutputPowerLimited();
  lwOutput["gammaEnabled"] = runtimeOutputGammaEnabled();
  lwOutput["gammaValue"] = runtimeOutputGammaValue();
  lwOutput["calibration"]["red"] = runtimeOutputCalibrationRed();
  lwOutput["calibration"]["green"] = runtimeOutputCalibrationGreen();
  lwOutput["calibration"]["blue"] = runtimeOutputCalibrationBlue();
  lwOutput["measuredFps"] = runtimeOutputMeasuredFps();
  runtimeReportOutputTiming(lwOutput);
  lwOutput["dithering"] = runtimeOutputDithering();
  const lightweaver::ConnectivityState& wifiState = config.wifiRuntime.connectivity;
  const char* wifiPhase = "setup-ap";
  switch (wifiState.phase) {
    case lightweaver::ConnectivityPhase::Joining: wifiPhase = "joining"; break;
    case lightweaver::ConnectivityPhase::HandoffReady: wifiPhase = "handoff-ready"; break;
    case lightweaver::ConnectivityPhase::HandoffAbandoned: wifiPhase = "handoff-abandoned"; break;
    case lightweaver::ConnectivityPhase::Station: wifiPhase = "station"; break;
    case lightweaver::ConnectivityPhase::Reconnecting: wifiPhase = "reconnecting"; break;
    case lightweaver::ConnectivityPhase::RecoveryAp: wifiPhase = "recovery-ap"; break;
    case lightweaver::ConnectivityPhase::SetupAp: break;
  }
  bool wifiTransition = lightweaver::connectivityTransitionPending(wifiState) ||
      config.wifiRuntime.stationLinkPending;
  doc["wifi"]["transport"] = config.activeTransport == WIFI_TRANSPORT_STATION ? "station" : "ap";
  doc["wifi"]["hostname"] = config.activeHostname;
  doc["wifi"]["ip"] = config.activeIp;
  doc["wifi"]["transition"] = wifiPhase;
  doc["wifi"]["phase"] = wifiPhase;  // diagnostic alias retained for early clients
  doc["wifi"]["transitionPending"] = wifiTransition;
  doc["wifi"]["apActive"] = wifiState.apActive;
  doc["wifi"]["stationIp"] = config.wifiRuntime.stationIp;
  doc["wifi"]["handoffGeneration"] = wifiState.generation;
  doc["wifi"]["phaseStartedMs"] = wifiState.phaseStartedMs;
  doc["wifi"]["lastAttemptMs"] = wifiState.lastAttemptMs;
  doc["wifi"]["attemptCount"] = config.wifiRuntime.attemptCount;
  doc["wifi"]["lastError"] = config.wifiRuntime.lastError;
  doc["wifi"]["failureStage"] = config.wifiRuntime.joinDiagnostics.failureStage;
  doc["wifi"]["failureReason"] = config.wifiRuntime.joinDiagnostics.failureReason;
  doc["wifi"]["driverReason"] = config.wifiRuntime.joinDiagnostics.driverReason;
  doc["wifi"]["networkBindingsPending"] = wifiState.networkBindingsPending;
  doc["wifi"]["wledListenerReady"] = wifiState.wledListenerReady;
  doc["wifi"]["artnetListenerReady"] = wifiState.artnetListenerReady;
  doc["wifi"]["lastBindingAttemptMs"] = wifiState.lastBindingAttemptMs;
  doc["wifi"]["configured"] = config.wifi.ssid.length() > 0;
  doc["wifi"]["ssid"] = config.wifi.ssid;
  doc["wifi"]["savedPasswordAvailable"] = config.wifi.password.length() > 0;
  String output;
  serializeJson(doc, output);
  return output;
}
