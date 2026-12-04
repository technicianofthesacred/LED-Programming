#include <Arduino.h>
#include <ArduinoJson.h>
#include <FastLED.h>
#include <SD.h>
#include <SPI.h>

#include "LightweaverPsramJson.h"
#include "LightweaverTypes.h"
#include "LightweaverHardwareCapabilities.h"
#include "LightweaverColorPipeline.h"
#include "LightweaverStorage.h"
#include "LightweaverConfigFileStore.h"
#include "LightweaverPatterns.h"
#include "LightweaverControls.h"
#include "LightweaverWeb.h"
#include "LightweaverRuntimeApi.h"
#include "LightweaverFrameSource.h"
#include "LightweaverFirmwareBootHealth.h"
#include "LightweaverFirmwareUpdate.h"
#include "LightweaverOutputPolicy.h"
#include "LightweaverNativeArmPolicy.h"
#include "LightweaverRestartPolicy.h"
#include "LightweaverSequenceActivationPolicy.h"
#include "LightweaverSequencePlayback.h"
#include "LightweaverSequenceClock.h"
#include "LightweaverWledRealtime.h"
#include "LightweaverArtnet.h"
#include "LightweaverWledWebSocket.h"
#include "LightweaverProjectRepository.h"
#include "LightweaverCrashRecorder.h"
#include "LightweaverMedia.h"
#include "LightweaverShapeMapStore.h"
#include "LightweaverMic.h"
#include "LightweaverSoundLevels.h"
#include "LightweaverOwnerCapability.h"
#include "LightweaverExactWritePolicy.h"
#include "LightweaverCardNamePolicy.h"
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <esp_system.h>
#include <esp_heap_caps.h>
#include <mbedtls/sha256.h>

static_assert(LW_MAX_OUTPUTS <= LWSEQ_TOPOLOGY_V2_SLOTS,
              "sequence topology must describe every configured output");

// Task watchdog timeout. Must exceed the longest blocking call in the loop
// task — the look-change fade (fadeOutMs + fadeInMs, ~2s default) and SD reads.
#ifndef LW_WDT_TIMEOUT_S
#define LW_WDT_TIMEOUT_S 8
#endif

#ifndef LW_SD_CS
#define LW_SD_CS 10
#endif

#ifndef LW_SPI_MOSI
#define LW_SPI_MOSI 11
#endif

#ifndef LW_SPI_SCK
#define LW_SPI_SCK 12
#endif

#ifndef LW_SPI_MISO
#define LW_SPI_MISO 13
#endif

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

constexpr const char* LW_FACTORY_CONFIG_PATH = "/lightweaver.json";
constexpr const char* LW_FACTORY_RESET_RECOVERY_PATH = "/lightweaver.reset-recovery.json";

// The five pixel-scaled buffers (16 bytes per pixel combined) are allocated
// ONCE at boot from the loaded config's own totalPixels — see
// allocatePixelBuffers(). Statics sized at LW_MAX_PIXELS would now cost a
// megabyte of permanently resident RAM for a capacity almost no piece uses.
// There is deliberately no runtime resize and no free-and-realloc: every path
// that changes totalPixels (the wiring staging flow) reboots the card, so boot
// is the only allocation point and the heap can never fragment underneath
// FastLED, which holds raw pointers into these buffers for the life of the run.
CRGB* leds = nullptr;                                        // 3 B/px, logical canvas
CRGB* physicalLeds = nullptr;                                // 3 B/px, post-color-order
uint8_t* frameBuffer = nullptr;                              // 3 B/px, active LWSEQ frame
uint8_t* preparedSequenceFrameBuffer = nullptr;              // 3 B/px, staged LWSEQ frame
KaleidoscopePixelLookup* kaleidoscopePixelLookup = nullptr;  // 4 B/px, mapping lookup
// Pixel capacity the buffers above were actually allocated for. Every bound
// that used to read LW_MAX_PIXELS at runtime must read this instead.
uint16_t allocatedPixels = 0;
// Byte length of frameBuffer / preparedSequenceFrameBuffer (allocatedPixels*3),
// kept explicitly because sizeof() no longer answers the question.
uint32_t allocatedFrameBufferBytes = 0;
uint32_t preparedSequenceFrameGeneration = 0;

constexpr uint8_t LW_DISCOVERY_STEP_COUNT = LW_APPROVED_OUTPUT_GPIO_COUNT;
constexpr uint16_t LW_DISCOVERY_PIXELS_PER_OUTPUT = LW_FACTORY_BEACON_PIXEL_LIMIT;
constexpr uint8_t LW_DISCOVERY_BRIGHTNESS = LW_FACTORY_BEACON_BRIGHTNESS_LIMIT;

// Floor for the boot allocation. The factory beacon and safe-discovery paths
// run with NO valid config (totalPixels == 0) and still write
// LW_APPROVED_OUTPUT_GPIO_COUNT * LW_FACTORY_BEACON_PIXEL_LIMIT pixels into
// physicalLeds, so the buffers must cover them even on a blank card.
constexpr uint16_t LW_MIN_ALLOCATED_PIXELS = 512;
static_assert(LW_APPROVED_OUTPUT_GPIO_COUNT * LW_FACTORY_BEACON_PIXEL_LIMIT <=
                  LW_MIN_ALLOCATED_PIXELS,
              "the blank-card beacon writes one slice per approved GPIO; the allocation "
              "floor must cover every slice or a card with no project scribbles off the buffer");
// The owner watching a freshly flashed card has one strip in one port, so the
// full sweep IS the worst-case "is this thing alive?" wait before they decide
// the card is dead and pull power. Capping the sweep to the first few GPIOs was
// rejected: a port dropped from the sweep stays dark forever, which is the same
// misdiagnosis with a longer fuse. If the pin menu grows past this, shorten
// LW_FACTORY_BEACON_STEP_MS rather than silently make the owner wait longer.
// (The default control assignment claims 4/5/6/7, so a stock card actually
// sweeps 11 ports / 33s; 45s is the ceiling if every control is moved away.)
constexpr uint32_t LW_FACTORY_BEACON_MAX_SWEEP_MS = 45000;
static_assert(LW_APPROVED_OUTPUT_GPIO_COUNT * LW_FACTORY_BEACON_STEP_MS <=
                  LW_FACTORY_BEACON_MAX_SWEEP_MS,
              "widening the output pin menu must not push the blank-card beacon sweep past "
              "the longest wait an owner will give a card before calling it dead");
// Above this many bytes the request goes to PSRAM instead of internal RAM.
// Small installations stay entirely on-chip (no PSRAM dependency, no octal-bus
// latency on the render loop); only genuinely large pieces pay for SPIRAM.
constexpr size_t LW_INTERNAL_PIXEL_BUDGET_BYTES = 64u * 1024u;

OutputConfig outputs[LW_MAX_OUTPUTS];
ControlsConfig controls;
LookConfig looks[LW_MAX_LOOKS];

RuntimeConfig runtimeConfig;
LightweaverColorPipeline outputColorPipeline;
int8_t kaleidoscopeMappingZoneIndex[LW_MAX_KALEIDOSCOPE_MAPPINGS] = {};
// Which zone each runtime zone is copying right now (symmetry sides), and its
// flip bit. The project's configured value lives on ZoneConfig; a combo look
// can override it per zone, so the renderer reads this resolved copy instead.
// Runtime-only globals, never inside RuntimeConfig: 24 bytes total, not per copy.
static_assert(LW_MAX_ZONES == 12, "activeZoneMirrorSource's initializer lists one entry per zone");
// Symmetry sides stores its per-zone state in padding that already existed.
// These pin that: growing either struct multiplies across every RuntimeConfig
// copy (12 zones, and 32 looks x 12 look zones), so it must be a decision.
static_assert(sizeof(ZoneConfig) == 96, "ZoneConfig grew; it is copied per RuntimeConfig");
static_assert(sizeof(LookZoneConfig) == 68, "LookZoneConfig grew; 384 of them live in every RuntimeConfig");
// Zone sets (LightweaverZoneSymmetry.h): a set zone is geometry only, and its
// copy lives inside RuntimeConfig (3 sets x 12 zones). Pinned so growing it is
// a decision: 16-byte String + 6 ranges x 4 + three bytes, padded to 4.
static_assert(sizeof(ZoneSetZone) == sizeof(String) + 28,
              "ZoneSetZone grew; 36 of them live in every RuntimeConfig");
static_assert(LW_MAX_ZONE_SETS == 3, "capabilities and Studio pin three extra arrangements");
// Which arrangement runtimeConfig.zones holds right now: 0 = the project's
// zones[], k = zoneSets[k-1]. While a set is active, savedBaseZones keeps the
// base zones (geometry and appearance) so the next base look restores them
// exactly. Runtime-only globals, never inside RuntimeConfig.
uint8_t activeZoneSet = 0;
bool savedBaseZonesValid = false;
uint8_t savedBaseZoneCount = 0;
ZoneConfig savedBaseZones[LW_MAX_ZONES];
uint8_t activeZoneMirrorSource[LW_MAX_ZONES] = {
    LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR,
    LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR,
    LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR, LW_ZONE_NO_MIRROR};
bool activeZoneMirrorFlip[LW_MAX_ZONES] = {};

String pieceName = "Lightweaver";
String runtimeMode = "sequence";
String startupLookId;
String ledType = "WS2812B";
String ledColorOrder = "GRB";

uint8_t outputCount = 0;
uint8_t lookCount = 0;
uint16_t totalPixels = 0;
float brightnessLimit = 0.45f;
uint32_t ledMaxMilliamps = LW_DEFAULT_MAX_MILLIAMPS;
// Cached numeric form of ledColorOrder, refreshed once per frame so the
// per-pixel remap is a switch instead of 5 String compares (0=RGB passthrough,
// 1=GRB, 2=BRG, 3=BGR, 4=RBG, 5=GBR).
uint8_t ledColorOrderCode = 1;
float fadeScale = 1.0f;
// Output frames pushed since boot (low 16 bits go in the /api/frame header).
uint32_t outputFrameCounter = 0;
uint16_t provisionalNativeArmedZones = 0;
uint8_t lastRequestedOutputBrightnessByte = 0;
uint8_t lastOutputBrightnessByte = 0;
bool outputPowerLimited = false;
OutputSourceClass lastOutputSourceClass = OUTPUT_LOCAL;
uint32_t outputShowCount = 0;
uint32_t outputFpsWindowStartedAt = 0;
uint16_t measuredOutputFps = 0;
bool outputDithering = false;

uint8_t currentLookIndex = 0;
// The selected renderer is not always one of the installed playlist looks.
// Studio may select a compiled pattern directly, so currentLookIndex alone is
// not authoritative state for /api/patterns.
String activePatternId;
bool blackedOut = false;
bool ledOutputsReady = false;
const char* outputInitializationCode = "not-started";
const char* outputInitializationMessage = "output initialization has not started";
bool wiringProbationActive = false;
uint32_t wiringProbationDeadlineMs = 0;
bool safeDiscoveryMode = false;
uint8_t safeDiscoveryBatchIndex = 0;
bool factoryBeaconMode = false;
// The beacon's step list, as approved-GPIO indices. Only pins that actually
// received a FastLED controller this boot appear here — setupFactoryBeaconOutputs
// appends an entry in the same statement that registers the controller, so the
// sweep cannot address a pin nothing drives. It used to walk the whole approved
// list, which since the pin menu widened meant steps 0-3 landed on the DEFAULT
// control pins (4/5/6/7); those are skipped at registration, so a blank card
// sat dark for the first 12 seconds of every sweep and read as dead.
uint8_t factoryBeaconSteps[LW_APPROVED_OUTPUT_GPIO_COUNT] = {};
uint8_t factoryBeaconStepCount = 0;
// Owner-pinned beacon port. The sweep answers "is this card alive"; it cannot
// answer "is my strip on port 18", because the owner has to wait for that port
// to come round and then trust they read the timing right. Pinning lets Studio
// ask one port directly: light 18, look, answer. UINT8_MAX means "not pinned,
// keep sweeping".
//
// No reboot and no config are needed for this: setupFactoryBeaconOutputs has
// already given EVERY available approved GPIO its own controller and buffer
// slice, and handleLightweaverWeb() runs before the beacon's early return in
// loop(), so the HTTP API is live on a card with nothing on it. Pinning only
// changes which already-bound slice the frame fills.
uint8_t factoryBeaconPinnedStep = UINT8_MAX;
// A pin is a held request, not a mode. If Studio closes, crashes, or the owner
// walks away, the card must go back to advertising itself rather than sitting
// on one port forever looking like a fault. Studio re-asserts while its grid is
// open; silence past this window resumes the sweep.
uint32_t factoryBeaconPinExpiresAtMs = 0;
uint32_t safeDiscoveryStartedAtMs = 0;
bool runtimeSafeMode = false;
bool webRuntimeServing = false;
bool restartTransitionPending = false;
lightweaver::RestartFallbackState configRestartFallbackState;
bool wifiTransitionPending = false;
bool runtimeStorageKnownBlank = false;
String bootId;
uint32_t cardStateRevision = 0;
ErrorCode errorCode = ERROR_NONE;

// ---- Live-look resume record (power-cycle survival for /api/control tweaks) ----
LookTuning liveLookTuning;
uint32_t lookTuningSession = 0;
bool tuningInstalledLook = false;

void selectLookTuning(const String& patternId) {
  tuningInstalledLook = installedClientPatternIndex(runtimeConfig, patternId) >= 0;
  liveLookTuning = savedLookTuning(runtimeConfig, patternId);
  lookTuningSession = lookTuningSession == UINT32_MAX ? 1 : lookTuningSession + 1;
}

// ---- Playlist sequencing (timed dwell + cross-fade auto-advance) ----
// See PlaylistConfig in LightweaverTypes.h for the persisted project-JSON
// block. Play state is in memory and starts paused at boot.
// fadeTo() (below) is the codebase's only whole-output fade primitive
// (fadeScale, a brightness multiplier applied at render time) — it cannot
// blend the PIXEL CONTENT of two different patterns, only fade the currently
// rendered one up or down. A manual look change (selectLook()) fades all the
// way to 0 then swaps then fades back to 1, which is a true black frame for
// an instant. The playlist's auto-advance must never do that (locked rule:
// never fully black output), so its cross-fade fades down to a floor
// instead of to zero, swaps at the floor, then fades back up — playlist
// .fadeMs is split evenly across the down and up legs. See
// playlistCrossfadeToEntry() below.
constexpr float LW_PLAYLIST_CROSSFADE_FLOOR = 0.06f;
bool playlistPlaying = false;
uint8_t playlistEntryIndex = 0;
// millis() timestamp the current entry's dwell started counting from — set
// only once its cross-fade-in has completed (fadeTo() is synchronous), per
// the contract: "the entry's dwell counts from the moment the fade
// completes."
uint32_t playlistEntryStartedAtMs = 0;

struct PreparedSequence {
  File file;
  uint32_t frameCount = 0;
  uint16_t fps = 0;
  uint32_t frameBytes = 0;
  uint32_t stagedFrameGeneration = 0;
  size_t stagedFrameBytes = 0;
  bool ready = false;
};

enum class PreparedPatternSelectionKind : uint8_t {
  None,
  GlobalLook,
  GlobalCompiledPattern,
  ZonePattern,
};

struct PreparedPatternSelection {
  PreparedPatternSelectionKind kind = PreparedPatternSelectionKind::None;
  uint8_t lookIndex = 0;
  String targetId;
  String patternId;
  PreparedSequence sequence;
};

PreparedPatternSelection preparedPatternSelection;

File sequenceFile;
bool sequenceOpen = false;
uint32_t sequenceFrameCount = 0;
uint32_t sequenceFrameIndex = 0;
uint32_t sequenceFrameBytes = 0;
uint16_t sequenceFps = 24;
// Recorded playback is timed from real elapsed time, not from when the last
// frame happened to be drawn. See LightweaverSequenceClock.h.
LwSequenceClock sequenceClock;

// Where the time goes, so a slow recording or pattern can be diagnosed from
// /api/status instead of guessed at: the length of a main-loop pass, the LED
// write, and the per-frame read of a recording. The "window" values collect
// for one second and are then published by updateOutputTelemetry().
struct OutputTimingWindow {
  uint32_t loopPasses = 0;
  uint32_t loopPassSumUs = 0;
  uint32_t loopPassMaxUs = 0;
  uint32_t showMaxUs = 0;
  uint32_t sequenceReadMaxUs = 0;
};
OutputTimingWindow outputTimingWindow;
OutputTimingWindow outputTimingPublished;
uint32_t lastLoopPassAtUs = 0;
uint32_t sequenceFramesShown = 0;
uint32_t sequenceFramesSkipped = 0;

ControlState controlState;
uint32_t controlEventCounts[6] = {0, 0, 0, 0, 0, 0};
ControlEventType lastControlEvent = CONTROL_NONE;
uint32_t lastControlEventAt = 0;
float manualBrightness = 1.0f;
float manualSpeed = 1.0f;
int16_t manualHueShift = 0;
bool identifyActive = false;
uint32_t identifyStartedAt = 0;
uint32_t recoveryHoldUntilMs = 0;
uint32_t recoveryBrightnessBypassUntilMs = 0;
String recoveryPatternId = "warm-white";

// Custom-color (Color tile) state
uint8_t customHue = 32;          // 0..255 (FastLED hue space)
uint8_t customSaturation = 230;  // 0..255
bool customBreathe = false;
uint8_t breatheLowerPct = 85;
uint8_t breatheUpperPct = 100;
uint8_t breatheCycleSeconds = 9;
bool customDrift = false;
uint8_t driftHueMin = 0;
uint8_t driftHueMax = 255;

void applyRuntimeConfig(const RuntimeConfig& config);
void clampRuntimeOutputsToAllocation();
void rebuildKaleidoscopePixelLookup(const RuntimeConfig& config);
uint16_t configTotalPixels(const RuntimeConfig& config);
bool allocatePixelBuffers(uint16_t requestedPixels);
void releasePixelBuffers();
bool pixelBuffersReady();
void logPsramAvailability();
bool loadProfile();
bool setupLedOutputs();
bool setupFactoryBeaconOutputs();
bool setupSafeDiscoveryOutputs(uint8_t stepIndex);
void showFactoryBeaconFrame();
void showSafeDiscoveryFrame();
bool discoveryPinAvailable(uint8_t pin);
bool addLedsForPin(uint8_t pin, CRGB* start, uint16_t count);
void handleControlEvent(ControlEventType event);
void selectLook(int index);
bool selectLookInstant(int index);
bool applyPreparedLookInstant(uint8_t index, PreparedSequence* prepared);
bool startLook(uint8_t index, PreparedSequence* prepared = nullptr);
void closeSequence();
void clearPreparedPatternSelection(bool closePreparedFile = true);
bool prepareSequence(const LookConfig& look, PreparedSequence& prepared);
bool prepareLookForSelection(const LookConfig& look, bool zoneTargeted, PreparedSequence& prepared);
bool isPreparedSequenceReady(const PreparedSequence& prepared);
bool openSequence(const LookConfig& look, PreparedSequence* prepared = nullptr);
bool isLoadedLookRenderable(const LookConfig& look, bool zoneTargeted);
bool renderCurrentLook(bool force = false);
bool renderSequenceFrame(bool force = false);
void playlistPauseForManualChange();
bool playlistAdvanceToIndex(uint8_t targetIndex);
void applySequenceFrameBufferToLeds();
bool renderProceduralFrame(const String& preset);
bool renderPresetFrame(const String& preset);
bool isRecoveryPresetPattern(const String& id);
bool renderRecoveryPattern(const String& id, CRGB* target, uint16_t count, uint32_t now, const PatternModifiers& mods);
void applyLookToRuntimeZones(const LookConfig& look);
static void swapRuntimeZoneSet(const LookConfig& look);
static void resetZoneAnimationClocks();
void applyLookZoneToRuntimeZone(ZoneConfig& zone, const LookZoneConfig& lookZone);
void resolveActiveZoneMirrors(const RuntimeConfig& config, const LookConfig* look);
bool renderMirrorZone(const ZoneConfig& zone, uint8_t zoneIndex);
CRGB colorForPreset(const String& preset);
void showLeds();
void showLeds(uint8_t brightnessByte);
void pushPhysicalLeds(uint8_t brightnessByte, OutputSourceClass sourceClass);
void transmitPhysicalLeds(uint8_t brightnessByte, OutputSourceClass sourceClass);
void clearPhysicalLeds();
void recordPhysicalShow();
void updateOutputTelemetry(uint32_t now);
void copyLogicalToPhysicalLeds(OutputSourceClass sourceClass);
bool isValidLedColorOrder(const String& order);
uint8_t computeColorOrderCode(const String& order);
void fadeTo(float target, uint16_t durationMs);
uint8_t computeBrightnessByte();
float readBrightnessKnob();
bool pinIsPressed(int pin);
const char* controlEventLabel(ControlEventType event);
uint8_t findStartupLook();
void fail(ErrorCode code, const char* message);
void blinkError();
uint16_t readLe16(const uint8_t* bytes);
uint32_t readLe32(const uint8_t* bytes);
uint16_t clampPixels(int value);
float clampUnit(float value);
void startWiringProbation(bool bootedCandidate);
void showWiringProbationFrame();
void rollbackCandidateBeforeRestart(const char* reason);
void initializeBootIdentity();
void setOutputInitializationFailure(const char* code, const char* message);
void setOutputInitializationReady(const char* message);

template<uint8_t DATA_PIN>
bool addLedsForOrder(CRGB* start, uint16_t count) {
  if (ledType == "WS2815") {
    FastLED.addLeds<WS2815, DATA_PIN, RGB>(start, count);
  } else {
    FastLED.addLeds<WS2812B, DATA_PIN, RGB>(start, count);
  }
  return true;
}

void setup() {
  initializeBootIdentity();
  const bool firmwareBootProbation = beginLightweaverFirmwareBootHealth();
  // Store what the previous start-up left behind before anything else can
  // fail, then start this start-up's own breadcrumb.
  lightweaverCrashRecorderBoot();
  Serial.begin(115200);
  uint32_t serialWaitStart = millis();
  while (!Serial && millis() - serialWaitStart < 2000) {
    delay(10);
  }
  delay(200);
  pinMode(DEFAULT_STATUS_LED_PIN, OUTPUT);
  digitalWrite(DEFAULT_STATUS_LED_PIN, LOW);

  if (Serial) {
    Serial.println();
    Serial.println("Lightweaver standalone controller booting");
  }
  SPI.begin(LW_SPI_SCK, LW_SPI_MISO, LW_SPI_MOSI, LW_SD_CS);
  RuntimeLoadResult loadResult = loadRuntimeConfig(
      runtimeConfig, firmwareBootProbation
          ? RuntimeStorageAccessMode::ReadOnlyProbation
          : RuntimeStorageAccessMode::Normal);
  if (loadResult.ok && !loadResult.bootedCandidate) {
    loadClientPlaylist(runtimeConfig);
    loadClientPatterns(runtimeConfig);
    loadSavedLookTuning(runtimeConfig);
  }
  runtimeSafeMode = loadResult.safeMode;
  if (Serial) {
    Serial.print("Runtime source: ");
    Serial.print(loadResult.source == SOURCE_SD ? "sd" : loadResult.source == SOURCE_NVS ? "internal-flash" : "defaults");
    Serial.print(" / ");
    Serial.println(loadResult.message);
  }
  if (!loadResult.ok) {
    fail(ERROR_CONFIG, loadResult.message.c_str());
    return;
  }
  logPsramAvailability();
  // Size the pixel buffers from THIS boot's config, before applyRuntimeConfig()
  // fills the Kaleidoscope lookup and long before any slice reaches FastLED.
  // The floor covers the blank-card beacon, which renders with no config at all.
  if (!allocatePixelBuffers(configTotalPixels(runtimeConfig))) {
    fail(ERROR_CONFIG, "pixel buffer allocation failed");
    setOutputInitializationFailure("pixel-buffer-allocation",
                                   "pixel buffers could not be allocated for this boot");
    if (loadResult.bootedCandidate) rollbackCandidateBeforeRestart("candidate pixel buffer allocation failed");
    return;
  }
  applyRuntimeConfig(runtimeConfig);
  if (!runtimeConfig.maxMilliampsExplicit && outputCount > 0 && Serial) {
    // Not a rejection — a config without an explicit ceiling still runs. But
    // FastLED silently scales brightness down to hold 1500 mA, so an installer
    // who wired 100 A would otherwise see a dim piece and no explanation.
    Serial.print("WARNING: power limit defaulted to ");
    Serial.print(ledMaxMilliamps);
    Serial.println(" mA — set an explicit led.maxMilliamps in commissioning");
  }
  WiringSafetyStatus wiringSafety = getRuntimeWiringSafetyStatus();
  safeDiscoveryMode = wiringSafety.discoveryActive;
  safeDiscoveryBatchIndex = wiringSafety.discoveryBatchIndex;
  setupLightweaverControls(controls, controlState);
  String projectRepositoryMessage;
  const bool projectRepositoryReady = lightweaverProjectRepository().begin(
      projectRepositoryMessage, firmwareBootProbation);
  runtimeStorageKnownBlank = loadResult.storageKnownBlank;
  if (!projectRepositoryReady && Serial) {
    Serial.print("Card project repository disabled: ");
    Serial.println(projectRepositoryMessage);
  }
  setupLightweaverWeb(runtimeConfig, errorCode, totalPixels, currentLookIndex);
  webRuntimeServing = true;

  if (safeDiscoveryMode) {
    if (!setupSafeDiscoveryOutputs(wiringSafety.discoveryBatchIndex)) {
      String clearMessage;
      clearRuntimeWiringDiscovery(clearMessage);
      safeDiscoveryMode = false;
      fail(ERROR_PIN, "safe discovery output setup failed");
      return;
    }
  } else if (provisioningUsesFactoryBeacon(runtimeConfig.runtimePhase, outputCount)) {
    if (runtimeRecoveryAfterRestartPending()) {
      String recoveryMessage;
      if (!clearRuntimeRecoveryAfterRestart(recoveryMessage)) {
        fail(ERROR_CONFIG, "factory recovery marker clear failed");
        return;
      }
    }
    factoryBeaconMode = true;
    if (!setupFactoryBeaconOutputs()) {
      factoryBeaconMode = false;
      fail(ERROR_PIN, "factory beacon output setup failed");
      return;
    }
  } else {
    setupWledRealtime(leds, totalPixels);
    if (!setupLedOutputs()) {
      if (loadResult.bootedCandidate) rollbackCandidateBeforeRestart("candidate LED output setup failed");
      return;
    }
    // The card's own microphone: only on a card playing its project (the
    // blank-card beacon and safe discovery drive every approved pin), and only
    // when no LED output or control uses its pins. Nothing wired reports
    // "absent" and the card plays as before.
    lightweaverMicBegin(runtimeConfig);
    currentLookIndex = findStartupLook();
    fadeScale = 0.0f;

    if (!startLook(currentLookIndex)) {
      if (loadResult.bootedCandidate) rollbackCandidateBeforeRestart("candidate startup frame failed");
      return;
    }
    if (runtimeConfig.provisionalProject && !loadResult.bootedCandidate) {
      // A provisional (Find-my-strips bench) setup must not silently relight
      // the whole strip on an unattended boot. fadeScale stays 0: the internal
      // renderer holds dark, while Studio streaming (external source ignores
      // fadeScale) and the physical look buttons (selectLook -> fadeTo(1.0f))
      // both restore light on demand.
      fadeTo(0.0f, 0);
    } else {
      fadeTo(1.0f, looks[currentLookIndex].fadeInMs);
    }
    startWiringProbation(loadResult.bootedCandidate);

    setupArtnet(leds, totalPixels);
    setupWledWebSocket();

    if (runtimeRecoveryAfterRestartPending()) {
      runtimeRecoverLights("warm-white", 0.65f, true);
      String recoveryMessage;
      clearRuntimeRecoveryAfterRestart(recoveryMessage);
    }
  }

  // After a crash/brownout/watchdog reset the card comes back to its saved
  // look at its saved brightness: one crash in hours of running must not leave
  // a gallery piece white until someone restarts it (Adrian, 2026-11-25). Only
  // a crash loop (lwCrashLoopDetected: a second crash within a minute of the
  // first) comes up in the visible low-brightness warm-white state instead,
  // so a piece that cannot stay up on its saved look still shows it is alive.
  esp_reset_reason_t resetReason = esp_reset_reason();
  if (!safeDiscoveryMode && !factoryBeaconMode &&
      (resetReason == ESP_RST_BROWNOUT || resetReason == ESP_RST_PANIC ||
      resetReason == ESP_RST_TASK_WDT || resetReason == ESP_RST_INT_WDT ||
      resetReason == ESP_RST_WDT)) {
    const bool crashLoop = lightweaverCrashLoopDetected();
    if (Serial) {
      Serial.print(crashLoop ? "Recovering after a crash loop (reason "
                             : "Back on the saved look after an abnormal reset (reason ");
      Serial.print((int)resetReason);
      Serial.println(")");
    }
    if (crashLoop) runtimeRecoverLights("warm-white", 0.65f, true);
  }

  // Task watchdog: reboot if the loop task ever wedges (hung handler, blocked
  // SD read). The Arduino-ESP32 core pre-initializes the TWDT, so reconfigure
  // the timeout on IDF 5.x rather than re-initializing.
#if ESP_IDF_VERSION_MAJOR >= 5
  esp_task_wdt_config_t wdtConfig = {};
  wdtConfig.timeout_ms = LW_WDT_TIMEOUT_S * 1000;
  wdtConfig.idle_core_mask = 0;
  wdtConfig.trigger_panic = true;
  esp_task_wdt_reconfigure(&wdtConfig);
#else
  esp_task_wdt_init(LW_WDT_TIMEOUT_S, true);
#endif
  const bool watchdogReady = esp_task_wdt_add(NULL) == ESP_OK;

  // A pending A/B image becomes valid only after every card-local subsystem is
  // ready while storage is still in read-only probation mode. Network/router
  // reachability is deliberately absent from this health decision.
  if (firmwareBootProbation) {
    FirmwareUpdateReadinessInputs storageHealth;
    storageHealth.phase = loadResult.runtimePhase;
    storageHealth.configValid = loadResult.configValid;
    storageHealth.knownGoodProject = loadResult.knownGoodProject;
    storageHealth.storageKnownBlank = loadResult.storageKnownBlank;
    storageHealth.storageReadable = projectRepositoryReady;
    storageHealth.projectHeadPresent = lightweaverProjectRepository().currentHead().length() > 0;
    storageHealth.safeMode = loadResult.safeMode;
    const bool savedConfigHealthy = firmwareUpdateSavedConfigHealthy(storageHealth);
    confirmLightweaverFirmwareBootHealth(
        loadResult.ok, projectRepositoryReady,
        savedConfigHealthy,
        projectRepositoryReady, errorCode == ERROR_NONE,
        true, webRuntimeServing, watchdogReady,
        loadResult.storageKnownBlank ? runtimeOutputDriverReady() : runtimeOutputReady(), true,
        lightweaverProjectRepository().currentHead().c_str());
  }

  if (Serial) {
    Serial.print("Ready: ");
    Serial.print(pieceName);
    Serial.print(" / ");
    Serial.print(totalPixels);
    Serial.println(" pixels");
  }
}

void loop() {
  uint32_t now = millis();
  lightweaverCrashRecorderTick(now);
  {
    // Measurement only: how long one pass of this loop takes.
    const uint32_t nowUs = micros();
    if (lastLoopPassAtUs != 0) {
      const uint32_t passUs = nowUs - lastLoopPassAtUs;
      outputTimingWindow.loopPasses++;
      outputTimingWindow.loopPassSumUs += passUs;
      if (passUs > outputTimingWindow.loopPassMaxUs) outputTimingWindow.loopPassMaxUs = passUs;
    }
    lastLoopPassAtUs = nowUs ? nowUs : 1;
  }
  esp_task_wdt_reset();  // pet the watchdog every iteration, before any early return
  // Fades block this task, so playlist advance cannot run mid-fade.
  runtimeServicePlaylist();
  bool recoveryHoldActive = int32_t(recoveryHoldUntilMs - now) > 0;
  handleLightweaverWeb();
  handleLightweaverFirmwareBootHealth();
  lightweaverShapeMapService(runtimeConfig);
  // A web request can arm recovery inside handleLightweaverWeb(). Re-read the
  // deadline in this same loop tick so no stale stream/error/AP frame can
  // overwrite the recovery frame before the user sees it.
  recoveryHoldActive = int32_t(recoveryHoldUntilMs - millis()) > 0;

  // A successful config save owns this deadline. Other restart transactions
  // may cancel their shared dark-hold flag on failure, but must not cancel a
  // config save that has already replaced the active runtime state.
  if (lightweaver::configRestartFallbackDue(
          configRestartFallbackState, millis())) {
    delay(50);
    ESP.restart();
  }

  // Every restart transition clears the physical LEDs. Keep subsequent loop
  // ticks dark too: config saves may replace RuntimeConfig while a browser is
  // still deciding whether it can reboot the card, and no old sequence or
  // stream may render against that newly accepted state.
  if (restartTransitionPending) {
    delay(10);
    return;
  }

  if (safeDiscoveryMode) {
    showSafeDiscoveryFrame();
    delay(10);
    return;
  }

  if (factoryBeaconMode) {
    showFactoryBeaconFrame();
    delay(10);
    return;
  }

  if (lightweaverFirmwareUpdateOutputHeld()) {
    clearPhysicalLeds();
    delay(10);
    return;
  }

  if (wiringProbationActive && int32_t(millis() - wiringProbationDeadlineMs) >= 0) {
    rollbackCandidateBeforeRestart("candidate confirmation timed out");
    return;
  }

  if (recoveryHoldActive && ledOutputsReady) {
    PatternModifiers mods;
    mods.speed = 1.0f;
    mods.customHue = 32;
    mods.customSaturation = 230;
    bool rendered = renderRecoveryPattern(recoveryPatternId, leds, totalPixels, millis(), mods);
    if (!rendered && totalPixels > 0) fill_solid(leds, totalPixels, CRGB(255, 220, 170));
    showLeds();
    delay(10);
    return;
  }

  handleWledRealtime();
  handleArtnet();
  handleWledWebSocket();
  frameSourceTick();
  updateOutputTelemetry(now);

  if (errorCode != ERROR_NONE) {
    clearPhysicalLeds();
    blinkError();
    delay(5);
    return;
  }

  // Candidate probation must prove the new physical outputs without relying
  // on browser streaming: external playback is intentionally blocked while
  // the wiring is unconfirmed. Render the safety frame on-card for the entire
  // probation window so every output visibly shows blue first, green middle,
  // and red last before Studio is allowed to confirm it.
  if (wiringProbationActive) {
    showWiringProbationFrame();
    delay(10);
    return;
  }

  handleControlEvent(pollLightweaverControls(controls, controlState));

  if (identifyActive) {
    uint32_t elapsed = millis() - identifyStartedAt;
    uint32_t cycle = elapsed % 300;
    if (elapsed > 1500) {
      identifyActive = false;
    } else {
      fill_solid(leds, totalPixels, cycle < 150 ? CRGB::White : CRGB::Black);
      showLeds(220);
      delay(10);
      return;
    }
  }

  if (blackedOut) {
    delay(10);
    return;
  }

  if (frameSourceIsStreaming()) {
    // An external producer (WLED realtime / Art-Net) has already written
    // pixels into leds[] this tick. Skip the internal pattern renderer
    // entirely, but still apply the customer's master brightness ceiling
    // and push the frame to the strip so the dimmer knob still works
    // during streaming.
    showLeds();
  } else if (renderCurrentLook()) {
    showLeds();
  } else {
    delay(1);
  }
}

// Fit the live output geometry inside the buffers THIS boot allocated, and
// re-derive every output's start offset while doing it (start is a derived
// quantity, never config data).
//
// Clamping totalPixels alone was not a safety net, it only looked like one:
// copyLogicalToPhysicalLeds bounds its loop on the logical index but writes
// physicalLeds[start + segment.count - 1 - offset] on a reversed segment, and
// setupLedOutputs hands FastLED the raw slice physicalLeds + start for
// output.pixels entries. Both of those indices come from the OUTPUT and
// SEGMENT lengths, not from totalPixels, so an oversized output or segment ran
// past the allocation while totalPixels looked safe. Trimming start, pixels
// and every segment count against the same ceiling establishes
//     output.start + sum(segment counts) <= output.start + output.pixels
//                                        <= allocatedPixels
// for every output, which is precisely what both of those writes need.
void clampRuntimeOutputsToAllocation() {
  uint16_t used = 0;
  for (uint8_t outputIndex = 0; outputIndex < outputCount && outputIndex < LW_MAX_OUTPUTS;
       outputIndex++) {
    OutputConfig& output = outputs[outputIndex];
    output.start = used;
    const uint16_t roomForOutput =
        allocatedPixels > used ? uint16_t(allocatedPixels - used) : 0;
    if (output.pixels > roomForOutput) output.pixels = roomForOutput;
    uint16_t segmentUsed = 0;
    for (uint8_t segmentIndex = 0;
         segmentIndex < output.segmentCount && segmentIndex < LW_MAX_OUTPUT_SEGMENTS;
         segmentIndex++) {
      OutputSegmentConfig& segment = output.segments[segmentIndex];
      const uint16_t roomForSegment =
          output.pixels > segmentUsed ? uint16_t(output.pixels - segmentUsed) : 0;
      if (segment.count > roomForSegment) segment.count = roomForSegment;
      segmentUsed += segment.count;
    }
    used += output.pixels;
  }
  totalPixels = used;
}

void applyRuntimeConfig(const RuntimeConfig& config) {
  provisionalNativeArmedZones = 0;
  pieceName = config.pieceName;
  runtimeMode = config.mode;
  startupLookId = config.startupLookId;
  ledType = config.ledType;
  ledColorOrder = config.ledColorOrder;
  outputColorPipeline.configure(config.outputColor);
  brightnessLimit = config.brightnessLimit;
  ledMaxMilliamps = config.maxMilliamps;
  outputCount = config.outputCount;
  // Accumulate the request in 32 bits: each output may legally reach
  // LW_MAX_PIXELS on its own, so four summed into a uint16_t would wrap and
  // under-report what the config actually asked for.
  uint32_t requestedPixels = 0;
  for (uint8_t i = 0; i < outputCount; i++) {
    outputs[i] = config.outputs[i];
    requestedPixels += outputs[i].pixels;
  }
  // The buffers are sized once at boot, but a config POST applies the accepted
  // config immediately and only THEN marks the restart pending. A bigger piece
  // would otherwise index past the buffers for the few ticks before the reboot,
  // so the live geometry never outgrows what was actually allocated.
  clampRuntimeOutputsToAllocation();
  if (requestedPixels != totalPixels && Serial) {
    Serial.print("Applied config wants ");
    Serial.print(requestedPixels);
    Serial.print(" px but this boot allocated ");
    Serial.print(allocatedPixels);
    Serial.println(" px — outputs and segments trimmed until the pending restart re-allocates");
  }
  controls = config.controls;
  lookCount = config.lookCount;
  for (uint8_t i = 0; i < lookCount; i++) {
    looks[i] = config.looks[i];
  }
  rebuildKaleidoscopePixelLookup(config);
  // The config's own zones[] are what runtimeConfig holds now, whichever
  // arrangement was swapped in before; the next look start swaps again.
  activeZoneSet = 0;
  savedBaseZonesValid = false;
  // The zones may have changed shape, so no mirror from the previous config
  // survives; the next look start overlays its own on top of these.
  resolveActiveZoneMirrors(config, nullptr);
}

void rebuildKaleidoscopePixelLookup(const RuntimeConfig& config) {
  for (uint8_t mappingIndex = 0;
       mappingIndex < LW_MAX_KALEIDOSCOPE_MAPPINGS; mappingIndex++) {
    kaleidoscopeMappingZoneIndex[mappingIndex] = -1;
  }
  if (!replaceKaleidoscopePixelLookup(
          kaleidoscopePixelLookup, totalPixels, config.kaleidoscopeMappings,
          config.kaleidoscopeMappingCount)) return;
  for (uint8_t mappingIndex = 0;
       mappingIndex < config.kaleidoscopeMappingCount; mappingIndex++) {
    const KaleidoscopeMappingConfig& mapping =
        config.kaleidoscopeMappings[mappingIndex];
    for (uint8_t zoneIndex = 0; zoneIndex < config.zoneCount; zoneIndex++) {
      if (config.zones[zoneIndex].id == mapping.zoneId) {
        kaleidoscopeMappingZoneIndex[mappingIndex] = static_cast<int8_t>(zoneIndex);
        break;
      }
    }
  }
}

bool loadProfile() {
  File profileFile = SD.open("/lightweaver.json", FILE_READ);
  if (!profileFile) {
    fail(ERROR_PROFILE, "missing /lightweaver.json");
    return false;
  }

  JsonDocument doc;
  DeserializationError error = deserializeJson(doc, profileFile);
  profileFile.close();
  if (error) {
    fail(ERROR_PROFILE, error.c_str());
    return false;
  }

  pieceName = String(doc["piece"]["name"] | "Lightweaver");
  runtimeMode = String(doc["runtimeMode"] | "sequence");
  startupLookId = String(doc["startupLook"] | "");

  JsonObject led = doc["led"].as<JsonObject>();
  if (!led.isNull()) {
    ledType = String(led["type"] | "WS2812B");
    ledColorOrder = String(led["colorOrder"] | "GRB");
    brightnessLimit = clampUnit(led["brightnessLimit"] | 0.45f);
  }

  JsonObject controlsJson = doc["controls"].as<JsonObject>();
  if (!controlsJson.isNull()) {
    JsonObject encoder = controlsJson["encoder"].as<JsonObject>();
    if (!encoder.isNull()) {
      controls.encoderA = encoder["a"] | controls.encoderA;
      controls.encoderB = encoder["b"] | controls.encoderB;
      controls.encoderPress = encoder["press"] | controls.encoderPress;
    }
    controls.previous = controlsJson["previous"] | controls.previous;
    controls.next = controlsJson["next"] | controls.next;
    controls.blackout = controlsJson["blackout"] | controls.blackout;
    controls.brightness = controlsJson["brightness"] | controls.brightness;
    controls.statusLed = controlsJson["statusLed"] | controls.statusLed;
  }

  JsonArray outputArray = doc["outputs"].as<JsonArray>();
  // Accumulate in 32 bits. Each output alone may legally reach LW_MAX_PIXELS
  // (65535) now, so four of them summed into the uint16_t total would wrap and
  // sail past the "too large" check below rather than trip it.
  uint32_t profilePixels = 0;
  for (JsonVariant outputValue : outputArray) {
    if (outputCount >= LW_MAX_OUTPUTS) break;
    JsonObject output = outputValue.as<JsonObject>();
    int pixels = output["pixels"] | 0;
    if (pixels <= 0) continue;

    OutputConfig& config = outputs[outputCount];
    config.id = String(output["id"] | "");
    config.name = String(output["name"] | config.id.c_str());
    config.pin = output["pin"] | 0;
    config.pixels = clampPixels(pixels);
    config.start = static_cast<uint16_t>(profilePixels > UINT16_MAX ? UINT16_MAX : profilePixels);
    config.segmentCount = 1;
    config.segments[0].id = config.id + "-full";
    config.segments[0].count = config.pixels;
    config.segments[0].reversed = false;
    config.enabled = true;
    profilePixels += config.pixels;
    outputCount++;
  }

  if (outputCount == 0 || profilePixels == 0 || profilePixels > LW_MAX_PIXELS) {
    fail(ERROR_PIXELS, "profile pixel count is empty or too large");
    return false;
  }
  totalPixels = static_cast<uint16_t>(profilePixels);

  JsonArray lookArray = doc["looks"].as<JsonArray>();
  for (JsonVariant lookValue : lookArray) {
    if (lookCount >= LW_MAX_LOOKS) break;
    JsonObject lookJson = lookValue.as<JsonObject>();
    LookConfig& look = looks[lookCount];
    look.id = String(lookJson["id"] | "look");
    look.label = String(lookJson["label"] | look.id.c_str());
    look.mode = String(lookJson["mode"] | runtimeMode.c_str());
    look.file = String(lookJson["file"] | "");
    look.preset = String(lookJson["preset"] | look.id.c_str());
    look.fps = lookJson["fps"] | 24;
    look.loop = lookJson["loop"] | true;
    look.fadeOutMs = lookJson["fadeOutMs"] | 800;
    look.fadeInMs = lookJson["fadeInMs"] | 1200;
    look.brightness = clampUnit(lookJson["brightness"] | 0.35f);
    lookCount++;
  }

  if (lookCount == 0) {
    LookConfig& look = looks[0];
    look.id = runtimeMode == "preset" ? "warm-white" : "aurora";
    look.label = look.id;
    look.mode = runtimeMode == "sequence" ? "preset" : runtimeMode;
    look.preset = look.id;
    lookCount = 1;
  }

  return true;
}

// The pixel total a config implies, read WITHOUT touching runtime state so the
// boot allocation can be sized before applyRuntimeConfig() runs. Saturates at
// the uint16_t ceiling the storage layer already validates against.
uint16_t configTotalPixels(const RuntimeConfig& config) {
  uint32_t total = 0;
  for (uint8_t i = 0; i < config.outputCount && i < LW_MAX_OUTPUTS; i++) {
    total += config.outputs[i].pixels;
  }
  return total > UINT16_MAX ? UINT16_MAX : static_cast<uint16_t>(total);
}

void logPsramAvailability() {
  if (!Serial) return;
  Serial.print("PSRAM: ");
  if (psramFound()) {
    Serial.print("found, ");
    Serial.print(ESP.getPsramSize());
    Serial.print(" bytes total / ");
    Serial.print(ESP.getFreePsram());
    Serial.println(" bytes free");
  } else {
    // Not fatal. Small pieces allocate entirely from internal RAM; only a
    // configuration too large for internal RAM will fail the boot allocation.
    Serial.println("not found — large pixel counts will fail to allocate");
  }
}

bool pixelBuffersReady() {
  return leds != nullptr && physicalLeds != nullptr && frameBuffer != nullptr &&
         preparedSequenceFrameBuffer != nullptr && kaleidoscopePixelLookup != nullptr;
}

void releasePixelBuffers() {
  // Only ever reached from a FAILED allocation attempt, before FastLED has been
  // handed any of these pointers. A successful allocation is never freed.
  heap_caps_free(leds);
  heap_caps_free(physicalLeds);
  heap_caps_free(frameBuffer);
  heap_caps_free(preparedSequenceFrameBuffer);
  heap_caps_free(kaleidoscopePixelLookup);
  leds = nullptr;
  physicalLeds = nullptr;
  frameBuffer = nullptr;
  preparedSequenceFrameBuffer = nullptr;
  kaleidoscopePixelLookup = nullptr;
  allocatedPixels = 0;
  allocatedFrameBufferBytes = 0;
}

namespace {

// One all-or-nothing pass over the five buffers out of a single heap pool.
bool claimPixelBuffers(size_t count, uint32_t caps) {
  leds = static_cast<CRGB*>(heap_caps_calloc(count, sizeof(CRGB), caps));
  physicalLeds = static_cast<CRGB*>(heap_caps_calloc(count, sizeof(CRGB), caps));
  frameBuffer = static_cast<uint8_t*>(heap_caps_calloc(count, 3, caps));
  preparedSequenceFrameBuffer = static_cast<uint8_t*>(heap_caps_calloc(count, 3, caps));
  kaleidoscopePixelLookup = static_cast<KaleidoscopePixelLookup*>(
      heap_caps_calloc(count, sizeof(KaleidoscopePixelLookup), caps));
  return pixelBuffersReady();
}

}  // namespace

// Allocate the pixel-scaled buffers for this boot. Called exactly once, after
// the config is loaded and before any LED output is registered, because FastLED
// keeps the raw pointers for the life of the run and a config change always
// reboots the card. BENCH-VERIFY: FastLED's ESP32-S3 RMT driver reading CRGB
// out of PSRAM is not provable from source. If a >= 4096 px piece flickers or
// shows garbage, pin leds/physicalLeds to MALLOC_CAP_INTERNAL up to the largest
// count that fits and record the measured ceiling here.
bool allocatePixelBuffers(uint16_t requestedPixels) {
  releasePixelBuffers();

  // uint16_t in, so the floor is the only adjustment and 65535 is the ceiling.
  const size_t count =
      requestedPixels < LW_MIN_ALLOCATED_PIXELS ? LW_MIN_ALLOCATED_PIXELS : size_t(requestedPixels);
  const size_t bytesPerPixel = sizeof(CRGB) * 2 + 3 + 3 + sizeof(KaleidoscopePixelLookup);
  const size_t totalBytes = count * bytesPerPixel;

  const bool preferInternal = totalBytes <= LW_INTERNAL_PIXEL_BUDGET_BYTES;
  const uint32_t internalCaps = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
  const uint32_t spiramCaps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
  const uint32_t firstCaps = preferInternal ? internalCaps : spiramCaps;
  const uint32_t secondCaps = preferInternal ? spiramCaps : internalCaps;

  bool internalPool = preferInternal;
  if (!claimPixelBuffers(count, firstCaps)) {
    // The preferred pool could not cover the request. Try the other one before
    // giving up — a dead PSRAM chip should not strand a piece that internal RAM
    // could still hold, and a full internal heap should not strand a small one.
    releasePixelBuffers();
    internalPool = !preferInternal;
    if (!claimPixelBuffers(count, secondCaps)) {
      releasePixelBuffers();
      if (Serial) {
        Serial.print("Pixel buffer allocation failed for ");
        Serial.print(count);
        Serial.print(" pixels (");
        Serial.print(totalBytes);
        Serial.println(" bytes) in both internal RAM and PSRAM");
      }
      return false;
    }
  }

  allocatedPixels = static_cast<uint16_t>(count);
  allocatedFrameBufferBytes = static_cast<uint32_t>(count) * 3u;
  if (Serial) {
    Serial.print("Pixel buffers: ");
    Serial.print(count);
    Serial.print(" px / ");
    Serial.print(totalBytes);
    Serial.print(" bytes from ");
    Serial.println(internalPool ? "internal RAM" : "PSRAM");
  }
  return true;
}

bool setupLedOutputs() {
  ledOutputsReady = false;
  if (!pixelBuffersReady()) {
    setOutputInitializationFailure("project-output", "pixel buffers unavailable");
    // Never hand FastLED a null slice: it would keep the pointer forever and
    // write through it on every show().
    fail(ERROR_CONFIG, "pixel buffers unavailable");
    return false;
  }
  if (outputCount == 0) {
    setOutputInitializationFailure("project-output", "no LED outputs configured");
    fail(ERROR_CONFIG, "no LED outputs configured");
    return false;
  }
  FastLED.setCorrection(TypicalLEDStrip);
  // FastLED owns one controller group, so this ceiling applies to the combined
  // draw of every output registered below rather than independently per GPIO.
  // Runtime parsing guarantees a conservative nonzero fallback, and production
  // packages cannot pass strict validation without an explicit safe value.
  FastLED.setMaxPowerInVoltsAndMilliamps(5, ledMaxMilliamps);
  uint8_t addedPins[LW_MAX_OUTPUTS] = {};
  uint8_t addedPinCount = 0;
  auto wasAdded = [&](uint8_t pin) {
    for (uint8_t j = 0; j < addedPinCount; j++) {
      if (addedPins[j] == pin) return true;
    }
    return false;
  };
  auto markAdded = [&](uint8_t pin) {
    if (addedPinCount < sizeof(addedPins)) addedPins[addedPinCount++] = pin;
  };

  for (uint8_t i = 0; i < outputCount; i++) {
    OutputConfig& output = outputs[i];
    if (!addLedsForPin(output.pin, physicalLeds + output.start, output.pixels)) {
      setOutputInitializationFailure("project-output", "an LED output pin could not be initialized");
      if (Serial) {
        Serial.print("Unsupported LED output pin: ");
        Serial.println(output.pin);
      }
      fail(ERROR_PIN, "unsupported LED output pin");
      return false;
    }
    markAdded(output.pin);
    if (Serial) {
      Serial.print("LED output ");
      Serial.print(output.id);
      Serial.print(" -> GPIO ");
      Serial.print(output.pin);
      Serial.print(" / ");
      Serial.print(output.pixels);
      Serial.println(" px");
    }
  }

  ledOutputsReady = true;
  setOutputInitializationReady("configured project outputs initialized");
  FastLED.setDither(false);
  clearPhysicalLeds();
  return true;
}

bool setupFactoryBeaconOutputs() {
  ledOutputsReady = false;
  factoryBeaconStepCount = 0;
  if (!pixelBuffersReady()) {
    setOutputInitializationFailure("factory-beacon", "pixel buffers unavailable");
    return false;
  }
  FastLED.setDither(false);
  FastLED.setCorrection(TypicalLEDStrip);
  FastLED.setMaxPowerInVoltsAndMilliamps(5, LW_FACTORY_BEACON_MAX_MILLIAMPS);
  for (uint8_t i = 0; i < LW_APPROVED_OUTPUT_GPIO_COUNT; i++) {
    if (!discoveryPinAvailable(LW_APPROVED_OUTPUT_GPIOS[i])) continue;
    uint16_t bufferStart = uint16_t(i) * LW_FACTORY_BEACON_PIXEL_LIMIT;
    if (!addLedsForPin(LW_APPROVED_OUTPUT_GPIOS[i], physicalLeds + bufferStart,
                       LW_FACTORY_BEACON_PIXEL_LIMIT)) {
      setOutputInitializationFailure("factory-beacon", "a beacon output pin could not be initialized");
      return false;
    }
    // Admitting the beacon step and registering the controller are deliberately
    // the same act. Two separately-derived lists is exactly how the sweep came
    // to pulse pins FastLED was never given.
    factoryBeaconSteps[factoryBeaconStepCount++] = i;
  }
  // Every approved GPIO is claimed by a control pin: there is no port left to
  // pulse, and reporting ready would leave the beacon silently showing nothing.
  if (factoryBeaconStepCount == 0) {
    setOutputInitializationFailure("factory-beacon", "no output GPIO is available for the factory beacon");
    return false;
  }
  FastLED.clear(false);
  ledOutputsReady = true;
  setOutputInitializationReady("factory beacon output driver initialized");
  clearPhysicalLeds();
  return true;
}

bool setupSafeDiscoveryOutputs(uint8_t stepIndex) {
  ledOutputsReady = false;
  if (!pixelBuffersReady()) {
    setOutputInitializationFailure("safe-discovery", "pixel buffers unavailable");
    return false;
  }
  if (stepIndex >= LW_DISCOVERY_STEP_COUNT) {
    setOutputInitializationFailure("safe-discovery", "discovery step is out of range");
    return false;
  }
  uint8_t pin = factoryBeaconPinForStep(stepIndex);
  if (!discoveryPinAvailable(pin)) {
    setOutputInitializationFailure("safe-discovery", "discovery GPIO is assigned to a control");
    return false;
  }

  FastLED.setDither(false);
  FastLED.setCorrection(TypicalLEDStrip);
  FastLED.setMaxPowerInVoltsAndMilliamps(5, LW_FACTORY_BEACON_MAX_MILLIAMPS);
  if (!addLedsForPin(pin, physicalLeds, LW_FACTORY_BEACON_PIXEL_LIMIT)) {
    setOutputInitializationFailure("safe-discovery", "discovery output pin could not be initialized");
    return false;
  }
  FastLED.clear(false);
  ledOutputsReady = true;
  setOutputInitializationReady("safe discovery output driver initialized");
  safeDiscoveryStartedAtMs = millis();
  clearPhysicalLeds();
  showSafeDiscoveryFrame();
  return true;
}

void showFactoryBeaconFrame() {
  static uint8_t lastStep = UINT8_MAX;
  static bool lastPulseOn = false;
  static bool blackHeld = false;
  static uint32_t lastSafetyPollAtMs = 0;
  static WiringSafetyStatus safety;
  uint32_t now = millis();
  if (lastSafetyPollAtMs == 0 ||
      uint32_t(now - lastSafetyPollAtMs) >= LW_FACTORY_BEACON_SAFETY_POLL_MS) {
    safety = getRuntimeWiringSafetyStatus();
    lastSafetyPollAtMs = now;
  }
  FactoryBeaconOwnershipInputs ownership;
  ownership.phase = runtimeConfig.runtimePhase;
  ownership.outputReady = ledOutputsReady;
  ownership.commandActivity = frameSourceIsStreaming() || identifyActive;
  ownership.wifiTransition = restartTransitionPending;
  ownership.candidateActive = safety.candidateState != WIRING_CANDIDATE_NONE || safety.hasCandidate;
  ownership.discoveryActive = safety.discoveryActive;
  ownership.recoveryActive = int32_t(recoveryHoldUntilMs - now) > 0;
  if (!factoryBeaconMayOwnOutput(ownership)) {
    if (!blackHeld) clearPhysicalLeds();
    blackHeld = true;
    return;
  }
  blackHeld = false;

  // Sweep the REGISTERED outputs, not the whole approved menu: a step whose pin
  // has no FastLED controller transmits nothing, so it reads to the owner as a
  // dead card rather than as "not this port".
  if (factoryBeaconStepCount == 0) return;
  // A pinned port holds one step; an expired or absent pin falls back to the
  // sweep. The pulse rhythm is deliberately shared: a pinned port blinks the
  // same flash-twice signature, so the owner is reading one familiar signal
  // rather than learning a second one.
  bool pinned = factoryBeaconPinnedStep < factoryBeaconStepCount &&
                int32_t(factoryBeaconPinExpiresAtMs - now) > 0;
  if (!pinned && factoryBeaconPinnedStep != UINT8_MAX) factoryBeaconPinnedStep = UINT8_MAX;
  uint8_t step = pinned
      ? factoryBeaconPinnedStep
      : uint8_t((now / LW_FACTORY_BEACON_STEP_MS) % factoryBeaconStepCount);
  uint32_t elapsedInStep = now % LW_FACTORY_BEACON_STEP_MS;
  bool pulseOn = factoryBeaconPulseOn(elapsedInStep);
  // Buffer slices stay keyed to the approved-GPIO index, because that is the
  // offset setupFactoryBeaconOutputs handed each controller.
  uint8_t slot = factoryBeaconSteps[step];
  uint8_t activePin = LW_APPROVED_OUTPUT_GPIOS[slot];
  (void)activePin;
  if (step != lastStep) {
    // FastLED cannot unregister controllers. Electrically retire the previous
    // approved output by transmitting black to every registered controller
    // before any data is placed in the next pin's private buffer slice.
    clearPhysicalLeds();
    lastStep = step;
    lastPulseOn = false;
  }
  if (pulseOn == lastPulseOn) return;
  fill_solid(physicalLeds, LW_APPROVED_OUTPUT_GPIO_COUNT * LW_FACTORY_BEACON_PIXEL_LIMIT,
             CRGB::Black);
  if (pulseOn) {
    uint16_t bufferStart = uint16_t(slot) * LW_FACTORY_BEACON_PIXEL_LIMIT;
    fill_solid(physicalLeds + bufferStart, LW_FACTORY_BEACON_PIXEL_LIMIT,
               CRGB(255, 96, 24));
  }
  transmitPhysicalLeds(LW_FACTORY_BEACON_BRIGHTNESS_LIMIT, OUTPUT_LOCAL);
  lastPulseOn = pulseOn;
}

void showSafeDiscoveryFrame() {
  static bool lastPulseOn = false;
  if (!ledOutputsReady) return;
  bool pulseOn = factoryBeaconPulseOn(millis() - safeDiscoveryStartedAtMs);
  if (pulseOn == lastPulseOn) return;
  fill_solid(physicalLeds, LW_FACTORY_BEACON_PIXEL_LIMIT, CRGB::Black);
  if (pulseOn) {
    fill_solid(physicalLeds, LW_FACTORY_BEACON_PIXEL_LIMIT, CRGB(255, 96, 24));
  }
  transmitPhysicalLeds(LW_DISCOVERY_BRIGHTNESS, OUTPUT_LOCAL);
  lastPulseOn = pulseOn;
}

bool discoveryPinAvailable(uint8_t pin) {
  const int controlPins[] = {
    controls.encoderA, controls.encoderB, controls.encoderPress,
    controls.encoderPressAlt, controls.previous, controls.next,
    controls.blackout, controls.brightness, controls.statusLed,
  };
  for (int controlPin : controlPins) {
    if (controlPin >= 0 && pin == controlPin) return false;
  }
  return true;
}

// FastLED.addLeds<CHIPSET, DATA_PIN, RGB> takes DATA_PIN as a COMPILE-TIME
// template parameter, so every pin an installer may choose has to be
// instantiated here — the switch IS the pin menu. The cases must stay in exact
// agreement with LW_CARD_HARDWARE_OUTPUT_GPIOS (Studio reads the same list from
// the contract JSON); tests/../lightweaver/tests/hardware-capability-contract.mjs
// diffs the two.
//
// Everything NOT in this list on an ESP32-S3 N16R8, and why:
//   0, 3, 45, 46  strapping pins — a strip's idle level changes boot mode
//   10, 11, 12, 13 claimed by the microSD SPI bus (LW_SD_CS/MOSI/SCK/MISO)
//   19, 20        native USB D-/D+ — the flashing and serial path
//   26..37        SPI flash + the octal PSRAM bus on this module
//   39            approved as LED output; unavailable for JTAG TCK while used
//   43, 44        UART0 TX/RX — the boot log an owner reads during recovery
// Collisions with CONTROL pins are a runtime concern, not a compile-time one:
// controls are freely assignable, so discoveryPinAvailable() (this file) and
// Studio's assertSupported() reject an output that lands on a claimed control.
// Note the default control assignment already claims 4/5/6/7, so those four
// only become usable outputs once the controls are moved.
bool addLedsForPin(uint8_t pin, CRGB* start, uint16_t count) {
  // A null slice means the boot allocation failed; registering it would hand
  // FastLED a pointer it writes through on every show() for the rest of the run.
  if (start == nullptr || !pixelBuffersReady()) return false;
  switch (pin) {
    case 4:
      return addLedsForOrder<4>(start, count);
    case 5:
      return addLedsForOrder<5>(start, count);
    case 6:
      return addLedsForOrder<6>(start, count);
    case 7:
      return addLedsForOrder<7>(start, count);
    case 15:
      return addLedsForOrder<15>(start, count);
    case 16:
      return addLedsForOrder<16>(start, count);
    case 17:
      return addLedsForOrder<17>(start, count);
    case 18:
      return addLedsForOrder<18>(start, count);
    case 21:
      return addLedsForOrder<21>(start, count);
    case 38:
      return addLedsForOrder<38>(start, count);
    case 39:
      return addLedsForOrder<39>(start, count);
    case 40:
      return addLedsForOrder<40>(start, count);
    case 41:
      return addLedsForOrder<41>(start, count);
    case 42:
      return addLedsForOrder<42>(start, count);
    case 47:
      return addLedsForOrder<47>(start, count);
    case 48:
      return addLedsForOrder<48>(start, count);
    default:
      return false;
  }
}

void setOutputInitializationFailure(const char* code, const char* message) {
  outputInitializationCode = code;
  outputInitializationMessage = message;
}

void setOutputInitializationReady(const char* message) {
  outputInitializationCode = "ready";
  outputInitializationMessage = message;
}

void handleControlEvent(ControlEventType event) {
  if (event != CONTROL_NONE) {
    uint8_t eventIndex = static_cast<uint8_t>(event);
    if (eventIndex < 6) controlEventCounts[eventIndex]++;
    lastControlEvent = event;
    lastControlEventAt = millis();
  }
  if (event == CONTROL_NEXT_LOOK) {
    selectLook(currentLookIndex + 1);
  } else if (event == CONTROL_PREVIOUS_LOOK) {
    selectLook(currentLookIndex == 0 ? lookCount - 1 : currentLookIndex - 1);
  } else if (event == CONTROL_BLACKOUT) {
    if (blackedOut) {
      blackedOut = false;
      if (runtimeConfig.provisionalProject)
        provisionalNativeArmedZones = nativeArmAllZones(runtimeConfig.zoneCount);
      fadeTo(1.0f, looks[currentLookIndex].fadeInMs);
    } else {
      fadeTo(0.0f, looks[currentLookIndex].fadeOutMs);
      clearPhysicalLeds();
      blackedOut = true;
    }
  } else if (event == CONTROL_BRIGHTER || event == CONTROL_DIMMER) {
    manualBrightness = applyRotaryBrightness(manualBrightness, event, controls.brightnessStep);
  }
}

void selectLook(int index) {
  if (lookCount == 0) return;
  uint8_t nextIndex = ((index % lookCount) + lookCount) % lookCount;
  if (nextIndex == currentLookIndex && !blackedOut &&
      (!runtimeConfig.provisionalProject || provisionalNativeArmedZones != 0)) return;
  PreparedSequence prepared;
  if (!prepareLookForSelection(looks[nextIndex], false, prepared)) return;

  // The rotary dial / physical next-previous buttons are the only live
  // caller of this function — a manual look change. The owner's hand wins:
  // pause the playlist rather than fight it on the next tick. See the
  // contract's "Any manual look change ... PAUSES the playlist" rule.
  playlistPauseForManualChange();

  fadeTo(0.0f, looks[currentLookIndex].fadeOutMs);
  closeSequence();
  currentLookIndex = nextIndex;
  blackedOut = false;
  if (!startLook(currentLookIndex, &prepared)) return;
  if (runtimeConfig.provisionalProject)
    provisionalNativeArmedZones = nativeArmAllZones(runtimeConfig.zoneCount);
  fadeTo(1.0f, looks[currentLookIndex].fadeInMs);
}

bool selectLookInstant(int index) {
  if (lookCount == 0) return false;
  uint8_t nextIndex = ((index % lookCount) + lookCount) % lookCount;
  PreparedSequence prepared;
  if (!prepareLookForSelection(looks[nextIndex], false, prepared)) return false;
  return applyPreparedLookInstant(nextIndex, &prepared);
}

bool applyPreparedLookInstant(uint8_t nextIndex, PreparedSequence* prepared) {
  if (looks[nextIndex].mode == "sequence" &&
      (prepared == nullptr || !isPreparedSequenceReady(*prepared))) {
    return false;
  }
  closeSequence();
  currentLookIndex = nextIndex;
  blackedOut = false;
  fadeScale = 1.0f;
  if (!startLook(currentLookIndex, prepared)) return false;
  showLeds();
  return true;
}

bool startLook(uint8_t index, PreparedSequence* prepared) {
  LookConfig& look = looks[index];
  if (Serial) {
    Serial.print("Starting look: ");
    Serial.print(look.label);
    Serial.print(" (");
    Serial.print(look.mode);
    Serial.println(")");
  }

  if (look.mode == "sequence") {
    if (!openSequence(look, prepared)) {
      fail(ERROR_SEQUENCE, "sequence open failed");
      return false;
    }
    applyLookToRuntimeZones(look);
    selectLookTuning(look.id);
    applySequenceFrameBufferToLeds();
    activePatternId = look.id;
    return true;
  }

  const String patternId = look.preset.length() > 0 ? look.preset : look.id;
  lightweaver::restartNativeRecipe(patternId.c_str(), millis());
  applyLookToRuntimeZones(look);
  selectLookTuning(look.id);
  bool rendered = renderCurrentLook(true);
  if (rendered) activePatternId = look.id;
  return rendered;
}

void closeSequence() {
  if (sequenceOpen) {
    sequenceFile.close();
    sequenceOpen = false;
  }
}

bool readSequenceMetadata(File& file, uint32_t& frameCount, uint16_t& fps, uint32_t& frameBytes) {
  uint8_t header[LWSEQ_HEADER_BYTES];
  if (file.read(header, LWSEQ_HEADER_BYTES) != LWSEQ_HEADER_BYTES) return false;
  if (memcmp(header, "LWSEQ1", 6) != 0) return false;

  uint16_t version = readLe16(header + 8);
  uint16_t channels = readLe16(header + 22);
  uint32_t pixelCount = readLe32(header + 12);
  frameCount = readLe32(header + 16);
  fps = readLe16(header + 20);
  frameBytes = pixelCount * channels;

  if (!sequenceOutputTopologyMatches(header, sizeof(header), outputs, outputCount)) {
    if (Serial) Serial.println("Sequence GPIO/count map is missing or changed; record again.");
    return false;
  }

  if (version != 1 || channels != 3 || pixelCount != totalPixels ||
      frameBytes > allocatedFrameBufferBytes || frameCount == 0 || fps == 0) return false;
  uint64_t requiredBytes = uint64_t(LWSEQ_HEADER_BYTES) + uint64_t(frameCount) * frameBytes;
  if (requiredBytes > file.size()) return false;
  return true;
}

bool sequenceIntegrityMatches(File& file, uint32_t declaredBytes, const String& declaredSha256) {
  if (declaredBytes == 0 || declaredSha256.length() != 64 || file.size() != declaredBytes) return false;
  mbedtls_sha256_context context;
  mbedtls_sha256_init(&context);
  mbedtls_sha256_starts_ret(&context, 0);
  file.seek(0);
  uint8_t buffer[256];
  size_t bytesSinceWatchdogService = 0;
  while (file.available()) {
    size_t read = file.read(buffer, sizeof(buffer));
    if (read == 0) break;
    mbedtls_sha256_update_ret(&context, buffer, read);
    bytesSinceWatchdogService += read;
    if (bytesSinceWatchdogService >= 4096) {
      esp_task_wdt_reset();
      yield();
      bytesSinceWatchdogService = 0;
    }
  }
  uint8_t digest[32];
  mbedtls_sha256_finish_ret(&context, digest);
  mbedtls_sha256_free(&context);
  const char* hex = "0123456789abcdef";
  char actual[65] = {};
  for (uint8_t index = 0; index < 32; index++) {
    actual[index * 2] = hex[(digest[index] >> 4) & 0x0f];
    actual[index * 2 + 1] = hex[digest[index] & 0x0f];
  }
  file.seek(0);
  return declaredSha256 == actual;
}

bool prepareSequence(const LookConfig& look, PreparedSequence& prepared) {
  if (look.file.length() == 0) return false;
  // microSD when it holds the file, otherwise the card's built-in memory.
  prepared.file = lightweaverOpenRecordedMedia(look.file.c_str());
  if (!prepared.file) return false;
  bool valid = sequenceIntegrityMatches(prepared.file, look.sequenceBytes, look.sequenceSha256) &&
      readSequenceMetadata(prepared.file, prepared.frameCount, prepared.fps, prepared.frameBytes);
  if (!valid) {
    prepared.file.close();
    return false;
  }
  preparedSequenceFrameGeneration++;
  if (preparedSequenceFrameGeneration == 0) preparedSequenceFrameGeneration++;
  size_t stagedFrameBytes =
      prepared.file.read(preparedSequenceFrameBuffer, prepared.frameBytes);
  if (stagedFrameBytes != prepared.frameBytes) {
    prepared.file.close();
    return false;
  }
  prepared.stagedFrameGeneration = preparedSequenceFrameGeneration;
  prepared.stagedFrameBytes = stagedFrameBytes;
  prepared.ready = true;
  return true;
}

bool prepareLookForSelection(const LookConfig& look, bool zoneTargeted, PreparedSequence& prepared) {
  if (!isLoadedLookRenderable(look, zoneTargeted)) return false;
  return look.mode != "sequence" || prepareSequence(look, prepared);
}

bool isPreparedSequenceReady(const PreparedSequence& prepared) {
  return preparedSequenceActivationReady(
      prepared.ready,
      prepared.stagedFrameGeneration,
      preparedSequenceFrameGeneration,
      prepared.frameBytes,
      prepared.stagedFrameBytes);
}

bool openSequence(const LookConfig& look, PreparedSequence* prepared) {
  PreparedSequence openedHere;
  PreparedSequence* verified = prepared ? prepared : &openedHere;
  if (!isPreparedSequenceReady(*verified) &&
      (prepared != nullptr || !prepareSequence(look, *verified))) {
    if (Serial) {
      Serial.print("Missing or invalid sequence file: ");
      Serial.println(look.file);
    }
    return false;
  }

  sequenceFile = verified->file;
  sequenceFrameCount = verified->frameCount;
  sequenceFps = verified->fps;
  sequenceFrameBytes = verified->frameBytes;
  memcpy(frameBuffer, preparedSequenceFrameBuffer, sequenceFrameBytes);
  verified->ready = false;

  sequenceOpen = true;
  // Frame 0 is staged above; the file is positioned at frame 1.
  sequenceFrameIndex = 1;
  lwSequenceClockStart(sequenceClock, millis());
  sequenceFramesShown = 1;
  sequenceFramesSkipped = 0;
  return true;
}

void applyLookZoneToRuntimeZone(ZoneConfig& zone, const LookZoneConfig& lookZone) {
  zone.patternId = lookZone.patternId;
  zone.brightness = lookZone.brightness;
  zone.speed = lookZone.speed;
  zone.hueShift = lookZone.hueShift;
  zone.customHue = lookZone.customHue;
  zone.customSaturation = lookZone.customSaturation;
  zone.customBreathe = lookZone.customBreathe;
  zone.breatheLowerPct = lookZone.breatheLowerPct;
  zone.breatheUpperPct = lookZone.breatheUpperPct;
  zone.breatheCycleSeconds = lookZone.breatheCycleSeconds;
  zone.customDrift = lookZone.customDrift;
  zone.blackout = lookZone.blackout;
}

// The runtime zone a combo-look entry lands on: the zone with its id, else the
// same position when that zone has not been claimed by id. Shared by the
// pattern apply and the mirror resolve so the two can never disagree.
static uint8_t lookZoneRuntimeTarget(const RuntimeConfig& config, const LookZoneConfig& lookZone,
                                     uint8_t lookZoneIndex, const bool* touched) {
  for (uint8_t zoneIndex = 0; zoneIndex < config.zoneCount; zoneIndex++) {
    if (config.zones[zoneIndex].id == lookZone.id) return zoneIndex;
  }
  if (lookZoneIndex < config.zoneCount && !touched[lookZoneIndex]) return lookZoneIndex;
  return LW_ZONE_NO_MIRROR;
}

// Symmetry sides: a look with per-zone entries decides mirroring for the zones
// it lists (an entry without mirrorOf plays its own pattern); every other zone,
// and every zone under a plain single-pattern look, keeps the project's
// configured mirror. Chains are dropped here too, so the renderer's one-pass
// "draw sources, then copy" order always holds even for a lenient parse.
void resolveActiveZoneMirrors(const RuntimeConfig& config, const LookConfig* look) {
  for (uint8_t zoneIndex = 0; zoneIndex < LW_MAX_ZONES; zoneIndex++) {
    const bool live = zoneIndex < config.zoneCount;
    activeZoneMirrorSource[zoneIndex] = live ? config.zones[zoneIndex].mirrorSource : LW_ZONE_NO_MIRROR;
    activeZoneMirrorFlip[zoneIndex] =
        live && (config.zones[zoneIndex].symmetryFlags & LW_ZONE_FLAG_MIRROR_FLIP);
  }
  // A look of a zone set carries appearance only: its mirrors are the set's,
  // already in config.zones[] by the time this runs.
  if (look && look->zoneSet == 0 && look->hasZoneLooks && look->zoneCount > 0) {
    bool touched[LW_MAX_ZONES] = {};
    for (uint8_t lookZoneIndex = 0; lookZoneIndex < look->zoneCount; lookZoneIndex++) {
      const LookZoneConfig& lookZone = look->zones[lookZoneIndex];
      const uint8_t target = lookZoneRuntimeTarget(config, lookZone, lookZoneIndex, touched);
      if (target >= config.zoneCount) continue;
      touched[target] = true;
      if (lwZoneSourceOnly(config.zones[target])) continue;
      activeZoneMirrorSource[target] = lookZone.mirrorSource;
      activeZoneMirrorFlip[target] = lookZone.symmetryFlags & LW_ZONE_FLAG_MIRROR_FLIP;
    }
  }
  for (uint8_t zoneIndex = 0; zoneIndex < config.zoneCount; zoneIndex++) {
    const uint8_t source = activeZoneMirrorSource[zoneIndex];
    if (source == LW_ZONE_NO_MIRROR) continue;
    if (source >= config.zoneCount || source == zoneIndex ||
        activeZoneMirrorSource[source] != LW_ZONE_NO_MIRROR) {
      activeZoneMirrorSource[zoneIndex] = LW_ZONE_NO_MIRROR;
    }
  }
}

// Zone sets: make runtimeConfig.zones hold the arrangement this look plays.
// Runs only while a look starts, after the cross-fade has taken the output to
// its floor, so no frame is ever drawn half in one arrangement and half in
// another. A swap blanks the canvas and restarts every zone's animation clock:
// both belong to the geometry that just went away. A recording (sequence look)
// plays pixels 1:1 and never changes the arrangement.
static void swapRuntimeZoneSet(const LookConfig& look) {
  const uint8_t wanted = look.mode == "sequence" ? activeZoneSet : look.zoneSet;
  if (wanted == activeZoneSet || wanted > runtimeConfig.zoneSetCount) return;
  if (activeZoneSet == 0) {
    for (uint8_t i = 0; i < LW_MAX_ZONES; i++) savedBaseZones[i] = runtimeConfig.zones[i];
    savedBaseZoneCount = runtimeConfig.zoneCount;
    savedBaseZonesValid = true;
  }
  if (wanted == 0) {
    if (!savedBaseZonesValid) return;
    for (uint8_t i = 0; i < LW_MAX_ZONES; i++) runtimeConfig.zones[i] = savedBaseZones[i];
    runtimeConfig.zoneCount = savedBaseZoneCount;
    savedBaseZonesValid = false;
  } else {
    const ZoneSetConfig& set = runtimeConfig.zoneSets[wanted - 1];
    runtimeConfig.zoneCount =
        lwApplyZoneSet(runtimeConfig.zones, LW_MAX_ZONES, set.zones, set.zoneCount);
  }
  activeZoneSet = wanted;
  if (leds && totalPixels > 0) fill_solid(leds, totalPixels, CRGB::Black);
  resetZoneAnimationClocks();
}

uint8_t runtimeActiveZoneSet() { return activeZoneSet; }

void applyLookToRuntimeZones(const LookConfig& look) {
  removeActiveClientPatternOverrides(runtimeConfig);
  swapRuntimeZoneSet(look);
  resolveActiveZoneMirrors(runtimeConfig, &look);
  if (runtimeConfig.zoneCount == 0) return;

  if (look.hasZoneLooks && look.zoneCount > 0) {
    runtimeConfig.syncZones = false;
    bool touched[LW_MAX_ZONES] = {};
    for (uint8_t lookZoneIndex = 0; lookZoneIndex < look.zoneCount; lookZoneIndex++) {
      const LookZoneConfig& lookZone = look.zones[lookZoneIndex];
      const uint8_t target = lookZoneRuntimeTarget(runtimeConfig, lookZone, lookZoneIndex, touched);
      if (target >= runtimeConfig.zoneCount) continue;
      applyLookZoneToRuntimeZone(runtimeConfig.zones[target], lookZone);
      touched[target] = true;
    }
    applyClientPatternOverrides(runtimeConfig, look.id);
    return;
  }

  String patternId = look.preset.length() > 0 ? look.preset : look.id;
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    runtimeConfig.zones[i].patternId = patternId;
    runtimeConfig.zones[i].blackout = false;
  }
  applyClientPatternOverrides(runtimeConfig, look.id);
}

// Find a look by id or preset in the loaded playlist. Missing ids fall back
// to the compiled procedural pattern renderer inside renderZone().
const LookConfig* findLookByExactId(const String& id) {
  for (uint8_t i = 0; i < lookCount; i++) {
    if (looks[i].id == id) return &looks[i];
  }
  return nullptr;
}

const LookConfig* findLookByPresetAlias(const String& preset) {
  for (uint8_t i = 0; i < lookCount; i++) {
    if (looks[i].preset == preset) return &looks[i];
  }
  return nullptr;
}

const LookConfig* findLookById(const String& id) {
  if (id.length() == 0) return lookCount ? &looks[currentLookIndex] : nullptr;
  const LookConfig* exact = findLookByExactId(id);
  return exact ? exact : findLookByPresetAlias(id);
}

bool isLoadedLookRenderable(const LookConfig& look, bool zoneTargeted) {
  if (look.mode == "combo") {
    if (zoneTargeted) return false;
    if (!look.hasZoneLooks || look.zoneCount == 0) return false;
    for (uint8_t i = 0; i < look.zoneCount; i++) {
      if (!isSupportedCompiledPattern(look.zones[i].patternId)) return false;
    }
    return true;
  }
  if (look.hasZoneLooks) return false;
  if (look.mode == "procedural") return isSupportedProceduralPattern(look.preset);
  if (look.mode == "preset") return isSupportedPresetPattern(look.preset);
  if (look.mode == "sequence") {
    if (zoneTargeted) return false;
    return look.file.length() > 0 && look.sequenceBytes > 0 &&
        look.sequenceSha256.length() == 64;
  }
  return false;
}

KaleidoscopeSample sampleKaleidoscope(
    const KaleidoscopeMappingConfig* mapping, uint16_t sourceLed) {
  if (!mapping || mapping->pointPoolStart + mapping->pointCount >
          runtimeConfig.kaleidoscopePointPoolCount) {
    return KaleidoscopeSample{};
  }
  return ::sampleKaleidoscope(
      mapping->pixelCount,
      runtimeConfig.kaleidoscopeOrderedPoints + mapping->pointPoolStart,
      mapping->pointCount,
      sourceLed);
}

bool renderZoneSlice(const ZoneConfig& zone, const LookConfig* look,
                     const PatternModifiers& mods, uint16_t start,
                     uint16_t count, uint32_t now,
                     const PatternCoordinateContext* context = nullptr) {
  if (count == 0 || start + count > totalPixels) return false;
  CRGB* zoneLeds = leds + start;
  if (zone.blackout) {
    fill_solid(zoneLeds, count, CRGB::Black);
    return true;
  }

  PatternCoordinateContext effectiveContext = context ? *context : PatternCoordinateContext{};
  effectiveContext.globalStart = start;
  effectiveContext.outputs = outputs;
  effectiveContext.outputCount = outputCount;
  context = &effectiveContext;
  bool rendered = false;
  if (!look) {
    rendered = renderProceduralPattern(zone.patternId, zoneLeds, count, now, mods, context);
    if (!rendered) rendered = renderPresetPattern(zone.patternId, zoneLeds, count, now, mods);
  } else if (look->mode == "procedural") {
    rendered = renderProceduralPattern(look->preset, zoneLeds, count, now, mods, context);
  } else if (look->mode == "preset") {
    rendered = renderPresetPattern(look->preset, zoneLeds, count, now, mods);
  }
  if (!rendered) return false;

  const uint8_t scale = uint8_t(constrain(int(zone.brightness * 255.0f), 0, 255));
  if (scale < 255) {
    for (uint16_t pixel = 0; pixel < count; pixel++) zoneLeds[pixel].nscale8(scale);
  }
  return true;
}

// One animation clock per zone, advanced by `elapsed * speed` each frame.
//
// Speed is a rate. The previous `uptime * speed` product meant every change to a
// zone's Speed teleported that zone's pattern by `uptime * delta` — 35 seconds
// of animation for a single 0.01 notch on a card that had been running an hour,
// growing without bound the longer the piece stayed on. Owners saw the strip
// lurch rather than speed up, and a drag across the slider looked like a scrub.
// Integrating instead keeps the pattern exactly where it is and only changes how
// fast it moves from that instant on.
//
// The sub-millisecond part of each step is carried forward in remainderQ10.
// Dropping it (the old `>> 10` per frame) cost a slow look most of its motion
// and made what was left uneven: at Speed 0.05 a 33 ms frame is worth 1.65 ms
// of pattern time, and truncation paid out 1 ms every frame, so the pattern
// ran at 61% of its speed. At a 16 ms frame it would have paid out nothing.
struct ZoneAnimationClock {
  uint32_t virtualMs = 0;
  uint32_t lastNow = 0;
  uint32_t remainderQ10 = 0;
  bool started = false;
};
static ZoneAnimationClock zoneAnimationClocks[LW_MAX_ZONES];

static void resetZoneAnimationClocks() {
  for (uint8_t i = 0; i < LW_MAX_ZONES; i++) zoneAnimationClocks[i] = ZoneAnimationClock{};
}

// millis() wraps every ~49.7 days; unsigned subtraction gives the true elapsed
// time across the wrap, which is why the delta is taken rather than the total.
static uint32_t advanceZoneAnimationClock(uint8_t zoneIndex, uint32_t now, float speed) {
  if (zoneIndex >= LW_MAX_ZONES) return now;
  ZoneAnimationClock& clock = zoneAnimationClocks[zoneIndex];
  if (!clock.started) {
    clock.started = true;
    clock.lastNow = now;
    clock.virtualMs = now;
    return clock.virtualMs;
  }
  const uint32_t elapsed = now - clock.lastNow;
  clock.lastNow = now;
  if (speed > 0.0f && elapsed) {
    uint32_t speedQ10 = static_cast<uint32_t>(speed * 1024.0f + 0.5f);
    if (speedQ10 == 0) speedQ10 = 1;
    const uint64_t advanceQ10 = static_cast<uint64_t>(elapsed) * speedQ10 + clock.remainderQ10;
    clock.virtualMs += static_cast<uint32_t>(advanceQ10 >> 10);
    clock.remainderQ10 = static_cast<uint32_t>(advanceQ10 & 1023U);
  }
  return clock.virtualMs;
}

bool renderZone(const ZoneConfig& zone, uint8_t zoneIndex, uint32_t now, float speedScale) {
  if (zone.rangeCount == 0) return false;
  if (!nativeArmZoneVisible(runtimeConfig.provisionalProject,
                            provisionalNativeArmedZones, zoneIndex)) {
    bool cleared = false;
    for (uint8_t r = 0; r < zone.rangeCount; r++) {
      const PixelRange& range = zone.ranges[r];
      if (range.count == 0 || range.start + range.count > totalPixels) continue;
      fill_solid(leds + range.start, range.count, CRGB::Black);
      cleared = true;
    }
    return cleared;
  }
  const LookConfig* look = isSupportedCompiledPattern(zone.patternId) ? nullptr : findLookById(zone.patternId);

  PatternModifiers mods;
  mods.speed = zone.speed * speedScale;
  mods.hueShift = wrapLookHue(zone.hueShift, liveLookTuning.hueOffset);
  mods.customHue = zone.customHue;
  mods.customSaturation = zone.customSaturation;
  mods.customBreathe = zone.customBreathe;
  mods.breatheLowerPct = zone.breatheLowerPct;
  mods.breatheUpperPct = zone.breatheUpperPct;
  mods.breatheCycleSeconds = zone.breatheCycleSeconds;
  mods.customDrift = zone.customDrift;
  mods.driftHueMin = zone.driftHueMin;
  mods.driftHueMax = zone.driftHueMax;
  mods.patternClockMs = advanceZoneAnimationClock(zoneIndex, now, mods.speed);
  mods.hasPatternClock = true;

  // Continuous zone (a symmetry side): the ranges are ONE pattern run in range
  // order, so each range renders its own slice of an index space as long as
  // the whole zone. Kaleidoscope reflection is never applied here — strict
  // validation refuses a mapping on a continuous zone, since its lookup is
  // defined on the range's own coordinates, not the side's.
  if (zone.symmetryFlags & LW_ZONE_FLAG_CONTINUOUS) {
    const uint32_t runLength = lwZoneLogicalLength(zone.ranges, zone.rangeCount, totalPixels);
    bool rendered = false;
    uint32_t logicalStart = 0;
    for (uint8_t r = 0; r < zone.rangeCount; r++) {
      const PixelRange& range = zone.ranges[r];
      if (!lwZoneRangeUsable(range, totalPixels)) continue;
      PatternCoordinateContext context;
      context.logicalStart = static_cast<uint16_t>(logicalStart);
      context.logicalCount = static_cast<uint16_t>(runLength);
      if (renderZoneSlice(zone, look, mods, range.start, range.count, now, &context)) rendered = true;
      logicalStart += range.count;
    }
    return rendered;
  }

  // Traverse each range once. The bounded lookup was built when the runtime
  // config was applied, so frame rendering performs no mapping scans or zone
  // String comparisons per pixel.
  bool any = false;
  for (uint8_t r = 0; r < zone.rangeCount; r++) {
    const PixelRange& range = zone.ranges[r];
    if (range.count == 0) continue;
    if (range.start + range.count > totalPixels) continue;
    const uint16_t end = static_cast<uint16_t>(range.start + range.count);
    uint16_t cursor = range.start;
    while (cursor < end) {
      const KaleidoscopePixelLookup& first = kaleidoscopePixelLookup[cursor];
      const bool mapped = first.mappingIndex >= 0 &&
          kaleidoscopeMappingZoneIndex[first.mappingIndex] == zoneIndex;
      const uint16_t runStart = cursor;
      if (!mapped) {
        do {
          cursor++;
          if (cursor >= end) break;
          const KaleidoscopePixelLookup& next = kaleidoscopePixelLookup[cursor];
          if (next.mappingIndex >= 0 &&
              kaleidoscopeMappingZoneIndex[next.mappingIndex] == zoneIndex) break;
        } while (true);
        if (renderZoneSlice(zone, look, mods, runStart,
                            static_cast<uint16_t>(cursor - runStart), now)) any = true;
        continue;
      }

      const uint8_t mappingIndex = static_cast<uint8_t>(first.mappingIndex);
      const int8_t sourceStep = first.sourceStep;
      uint16_t previousSource = first.sourceLed;
      cursor++;
      while (cursor < end) {
        const KaleidoscopePixelLookup& next = kaleidoscopePixelLookup[cursor];
        const int32_t expectedSource =
            static_cast<int32_t>(previousSource) + sourceStep;
        if (next.mappingIndex != first.mappingIndex || next.sourceStep != sourceStep ||
            next.sourceLed != expectedSource) break;
        previousSource = next.sourceLed;
        cursor++;
      }
      const KaleidoscopeMappingConfig& mapping =
          runtimeConfig.kaleidoscopeMappings[mappingIndex];
      PatternCoordinateContext context;
      context.sourcePixelCount = mapping.pixelCount;
      context.sourceStart = first.sourceLed;
      context.sourceStep = sourceStep;
      context.kaleidoscope = &mapping;
      if (renderZoneSlice(zone, look, mods, runStart,
                          static_cast<uint16_t>(cursor - runStart), now, &context)) any = true;
    }
  }
  return any;
}

LookTuningSpeedRange lookTuningSpeedRange() {
  LookTuningSpeedRange range;
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; ++i) {
    if (activeZoneMirrorSource[i] == LW_ZONE_NO_MIRROR) range.include(runtimeConfig.zones[i].speed);
  }
  return range;
}

bool renderCurrentLook(bool force) {
  // Legacy sequence path: only when zone 0 holds the entire strip and the
  // selected look is a frame sequence. Sequences predate zones; they take
  // over the whole canvas.
  if (lookCount && looks[currentLookIndex].mode == "sequence") {
    return renderSequenceFrame();
  }

  static uint32_t nextProceduralAt = 0;
  uint32_t now = millis();
  if (!force && now < nextProceduralAt) return false;
  nextProceduralAt = now + (1000 / DEFAULT_RENDER_FPS);

  if (runtimeConfig.zoneCount == 0) return false;

  // Room sound for shape looks: ease toward the last levels Studio sent, once
  // per rendered frame, or toward the card's own microphone when no Studio tab
  // is sending. Levels scale what a shape draws; no clock reads them.
  lightweaverMicPoll(now);
  lightweaver::soundLevels().tick(now);

  // Two passes: every zone that plays its own pattern first, then every
  // mirroring zone copies its (already drawn) source. resolveActiveZoneMirrors
  // guarantees a source never mirrors, so one pass of each is always enough,
  // whatever order the zones were declared in.
  const float speedScale = liveLookTuning.speedScale == 1.0f
      ? 1.0f : lookTuningSpeedRange().clamp(liveLookTuning.speedScale);
  bool anyRendered = false;
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (activeZoneMirrorSource[i] != LW_ZONE_NO_MIRROR) continue;
    // A source-only zone (layer arrangements) only names pixels other zones
    // draw; drawing it would paint over them.
    if (lwZoneSourceOnly(runtimeConfig.zones[i])) continue;
    if (renderZone(runtimeConfig.zones[i], i, now, speedScale)) anyRendered = true;
  }
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (activeZoneMirrorSource[i] == LW_ZONE_NO_MIRROR) continue;
    if (renderMirrorZone(runtimeConfig.zones[i], i)) anyRendered = true;
  }
  return anyRendered;
}

// A mirroring zone draws no pattern of its own: it copies its source zone's
// logical pixels, stretched to its own length, reversed when flipped. Its own
// blackout and the provisional arm gate still darken it, exactly as renderZone
// would. Only ever reached from renderCurrentLook(), so pixels streamed in over
// Art-Net, WLED realtime or HTTP are never touched by a mirror.
bool renderMirrorZone(const ZoneConfig& zone, uint8_t zoneIndex) {
  const uint8_t source = activeZoneMirrorSource[zoneIndex];
  if (zone.rangeCount == 0 || source >= runtimeConfig.zoneCount || source == zoneIndex ||
      activeZoneMirrorSource[source] != LW_ZONE_NO_MIRROR) {
    return false;
  }
  if (zone.blackout || !nativeArmZoneVisible(runtimeConfig.provisionalProject,
                                             provisionalNativeArmedZones, zoneIndex)) {
    bool cleared = false;
    for (uint8_t r = 0; r < zone.rangeCount; r++) {
      const PixelRange& range = zone.ranges[r];
      if (!lwZoneRangeUsable(range, totalPixels)) continue;
      fill_solid(leds + range.start, range.count, CRGB::Black);
      cleared = true;
    }
    return cleared;
  }
  const ZoneConfig& sourceZone = runtimeConfig.zones[source];
  return lwCopyMirroredZone(leds, totalPixels, sourceZone.ranges, sourceZone.rangeCount,
                            zone.ranges, zone.rangeCount, activeZoneMirrorFlip[zoneIndex]) > 0;
}

bool renderSequenceFrame(bool force) {
  if (!sequenceOpen) return false;

  // The frame that real elapsed time lands on. A frame that is already late
  // is skipped, so a 20-second recording takes 20 seconds.
  const LwSequenceStep step = lwSequenceClockAdvance(
      sequenceClock, millis(), sequenceFps, sequenceFrameCount, looks[currentLookIndex].loop);
  if (!step.show) {
    if (!force) return false;
    applySequenceFrameBufferToLeds();
    return true;
  }

  // Frames are normally read one after another, so the file is already in
  // place. It is moved only for a skipped frame or the jump back at a loop.
  const uint32_t readStartedUs = micros();
  const size_t frameOffset = static_cast<size_t>(
      lwSequenceFrameOffset(LWSEQ_HEADER_BYTES, step.frameIndex, sequenceFrameBytes));
  bool read = (step.frameIndex == sequenceFrameIndex || sequenceFile.seek(frameOffset)) &&
      sequenceFile.read(frameBuffer, sequenceFrameBytes) == sequenceFrameBytes;
  if (!read) {
    // One retry from an explicit position before the look is failed.
    read = sequenceFile.seek(frameOffset) &&
        sequenceFile.read(frameBuffer, sequenceFrameBytes) == sequenceFrameBytes;
  }
  if (!read) {
    fail(ERROR_SEQUENCE, "sequence read failed");
    return false;
  }
  const uint32_t readUs = micros() - readStartedUs;
  if (readUs > outputTimingWindow.sequenceReadMaxUs) outputTimingWindow.sequenceReadMaxUs = readUs;
  sequenceFrameIndex = step.frameIndex + 1;
  sequenceFramesShown++;
  sequenceFramesSkipped += step.skipped;

  applySequenceFrameBufferToLeds();
  return true;
}

void applySequenceFrameBufferToLeds() {
  applySequenceRgbFrame(leds, totalPixels, frameBuffer, sequenceFrameBytes);
  if (!runtimeConfig.provisionalProject) return;
  // A sequence bypasses renderZone(). Start dark, then copy only armed zone
  // ranges; even pixels omitted from every zone stay dark on provisional setup.
  fill_solid(leds, totalPixels, CRGB::Black);
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (!nativeArmZoneVisible(true, provisionalNativeArmedZones, i)) continue;
    const ZoneConfig& zone = runtimeConfig.zones[i];
    for (uint8_t r = 0; r < zone.rangeCount; r++) {
      const PixelRange& range = zone.ranges[r];
      if (range.count == 0 || range.start + range.count > totalPixels) continue;
      for (uint16_t pixel = range.start; pixel < range.start + range.count; pixel++) {
        leds[pixel] = CRGB(frameBuffer[pixel * 3], frameBuffer[pixel * 3 + 1],
                           frameBuffer[pixel * 3 + 2]);
      }
    }
  }
}

bool renderProceduralFrame(const String& preset) {
  PatternModifiers mods;
  mods.speed = manualSpeed;
  mods.hueShift = manualHueShift;
  mods.customHue = customHue;
  mods.customSaturation = customSaturation;
  mods.customBreathe = customBreathe;
  mods.breatheLowerPct = breatheLowerPct;
  mods.breatheUpperPct = breatheUpperPct;
  mods.breatheCycleSeconds = breatheCycleSeconds;
  mods.customDrift = customDrift;
  mods.driftHueMin = driftHueMin;
  mods.driftHueMax = driftHueMax;
  return renderProceduralPattern(preset, leds, totalPixels, millis(), mods);
}

bool renderPresetFrame(const String& preset) {
  PatternModifiers mods;
  mods.speed = manualSpeed;
  mods.hueShift = manualHueShift;
  mods.customHue = customHue;
  mods.customSaturation = customSaturation;
  mods.customBreathe = customBreathe;
  mods.breatheLowerPct = breatheLowerPct;
  mods.breatheUpperPct = breatheUpperPct;
  mods.breatheCycleSeconds = breatheCycleSeconds;
  mods.customDrift = customDrift;
  return renderPresetPattern(preset, leds, totalPixels, millis(), mods);
}

bool isRecoveryPresetPattern(const String& id) {
  return id == "warm-white" ||
         id == "cool-white" ||
         id == "photo-white" ||
         id == "blackout" ||
         id == "off" ||
         id == "test-red" ||
         id == "red" ||
         id == "test-green" ||
         id == "green" ||
         id == "test-blue" ||
         id == "blue" ||
         id == "test-white" ||
         id == "white";
}

bool renderRecoveryPattern(const String& id, CRGB* target, uint16_t count, uint32_t now, const PatternModifiers& mods) {
  if (isRecoveryPresetPattern(id)) return renderPresetPattern(id, target, count, mods);
  bool rendered = renderProceduralPattern(id, target, count, now, mods);
  if (!rendered) rendered = renderPresetPattern(id, target, count, mods);
  return rendered;
}

CRGB colorForPreset(const String& preset) {
  if (preset == "blackout" || preset == "off") return CRGB::Black;
  if (preset == "test-red" || preset == "red") return CRGB::Red;
  if (preset == "test-green" || preset == "green") return CRGB::Green;
  if (preset == "test-blue" || preset == "blue") return CRGB::Blue;
  if (preset == "test-white" || preset == "white") return CRGB::White;
  if (preset == "cool-white") return CRGB(190, 210, 255);
  if (preset == "photo-white") return CRGB(255, 238, 210);
  return CRGB(255, 170, 92);
}

void fadeTo(float target, uint16_t durationMs) {
  float start = fadeScale;
  uint32_t startMs = millis();
  if (durationMs == 0) {
    fadeScale = target;
    showLeds();
    return;
  }

  while (millis() - startMs < durationMs) {
    float t = float(millis() - startMs) / float(durationMs);
    fadeScale = start + ((target - start) * t);
    showLeds();
    esp_task_wdt_reset();  // fades block the loop task; keep the WDT fed
    delay(16);
  }

  fadeScale = target;
  showLeds();
}

void showLeds() {
  OutputSourceClass sourceClass = frameSourceIsStreaming() ? OUTPUT_EXTERNAL : OUTPUT_LOCAL;
  pushPhysicalLeds(computeBrightnessByte(), sourceClass);
}

void showLeds(uint8_t brightnessByte) {
  pushPhysicalLeds(brightnessByte, OUTPUT_LOCAL);
}

void pushPhysicalLeds(uint8_t brightnessByte, OutputSourceClass sourceClass) {
  outputFrameCounter++;
  copyLogicalToPhysicalLeds(sourceClass);
  transmitPhysicalLeds(brightnessByte, sourceClass);
}

void transmitPhysicalLeds(uint8_t brightnessByte, OutputSourceClass sourceClass) {
  FastLED.setBrightness(brightnessByte);
  lastRequestedOutputBrightnessByte = brightnessByte;
  lastOutputBrightnessByte = brightnessByte;
  if (ledMaxMilliamps > 0) {
    lastOutputBrightnessByte = calculate_max_brightness_for_power_mW(
      brightnessByte, 5UL * ledMaxMilliamps);
  }
  outputPowerLimited = lastOutputBrightnessByte < lastRequestedOutputBrightnessByte;
  lastOutputSourceClass = sourceClass;
  outputDithering = FastLED.getFPS() >= 100;
  FastLED.setDither(outputDithering);
  const uint32_t showStartedUs = micros();
  FastLED.show();
  const uint32_t showUs = micros() - showStartedUs;
  if (showUs > outputTimingWindow.showMaxUs) outputTimingWindow.showMaxUs = showUs;
  recordPhysicalShow();
}

void clearPhysicalLeds() {
  // Clear the complete allocated buffer, including factory-beacon slices which
  // are intentionally separate from the zero-output project runtime.
  if (physicalLeds == nullptr || allocatedPixels == 0) return;
  fill_solid(physicalLeds, allocatedPixels, CRGB::Black);
  transmitPhysicalLeds(0, OUTPUT_LOCAL);
}

void recordPhysicalShow() {
  outputShowCount++;
  updateOutputTelemetry(millis());
}

void updateOutputTelemetry(uint32_t now) {
  if (outputFpsWindowStartedAt == 0) {
    outputFpsWindowStartedAt = now;
    return;
  }
  uint32_t elapsed = now - outputFpsWindowStartedAt;
  if (elapsed < 1000) return;
  uint32_t fps = (outputShowCount * 1000UL) / elapsed;
  measuredOutputFps = fps > UINT16_MAX ? UINT16_MAX : uint16_t(fps);
  outputShowCount = 0;
  outputFpsWindowStartedAt = now;
  outputTimingPublished = outputTimingWindow;
  outputTimingWindow = OutputTimingWindow{};
}

void copyLogicalToPhysicalLeds(OutputSourceClass sourceClass) {
  // Resolve the color order once per frame, not once per pixel.
  ledColorOrderCode = computeColorOrderCode(ledColorOrder);
  if (!pixelBuffersReady()) return;
  uint16_t limit = totalPixels > allocatedPixels ? allocatedPixels : totalPixels;
  const bool sequencePhysicalFrame = sourceClass == OUTPUT_LOCAL && sequenceOpen &&
      lookCount && looks[currentLookIndex].mode == "sequence";
  const bool studioPhysicalFrame = sourceClass == OUTPUT_EXTERNAL &&
      (frameSourceActive() == FRAME_STUDIO_PHYSICAL ||
       frameSourceActive() == FRAME_HTTP_PHYSICAL);
  copyCanvasToPhysicalOutputs(physicalLeds, leds, limit, outputs, outputCount,
      sequencePhysicalFrame || studioPhysicalFrame, [&](const CRGB& color) {
        return outputColorPipeline.transform(color, ledColorOrderCode);
      });
}

uint8_t computeColorOrderCode(const String& order) {
  if (order == "GRB") return 1;
  if (order == "BRG") return 2;
  if (order == "BGR") return 3;
  if (order == "RBG") return 4;
  if (order == "GBR") return 5;
  return 0;  // RGB / unknown → passthrough
}

bool isValidLedColorOrder(const String& order) {
  return order == "RGB" || order == "GRB" || order == "BRG" ||
         order == "BGR" || order == "RBG" || order == "GBR";
}

uint8_t computeBrightnessByte() {
  OutputBrightnessInputs input{};
  input.brightnessLimit = brightnessLimit;
  input.lookBrightness = (lookCount ? looks[currentLookIndex].brightness : 0.35f) *
      liveLookTuning.brightnessScale;
  input.fadeScale = fadeScale;
  input.knob = int32_t(recoveryBrightnessBypassUntilMs - millis()) > 0 ? 1.0f : readBrightnessKnob();
  input.manualBrightness = manualBrightness;
  input.blackedOut = blackedOut;
  return composeOutputBrightness(
      input,
      frameSourceIsStreaming() ? OUTPUT_EXTERNAL : OUTPUT_LOCAL);
}

float readBrightnessKnob() {
  if (controls.brightness < 0) return 1.0f;
  int raw = analogRead(controls.brightness);
  return clampUnit(float(raw) / 4095.0f);
}

bool pinIsPressed(int pin) {
  return pin >= 0 && digitalRead(pin) == LOW;
}

const char* controlEventLabel(ControlEventType event) {
  switch (event) {
    case CONTROL_NEXT_LOOK:
      return "next";
    case CONTROL_PREVIOUS_LOOK:
      return "previous";
    case CONTROL_BLACKOUT:
      return "blackout";
    case CONTROL_BRIGHTER:
      return "brighter";
    case CONTROL_DIMMER:
      return "dimmer";
    case CONTROL_NONE:
    default:
      return "none";
  }
}

uint8_t findStartupLook() {
  if (startupLookId.length() == 0) return 0;
  for (uint8_t i = 0; i < lookCount; i++) {
    if (looks[i].id == startupLookId || looks[i].preset == startupLookId) return i;
  }
  return 0;
}

void fail(ErrorCode code, const char* message) {
  errorCode = code;
  if (Serial) {
    Serial.print("ERROR ");
    Serial.print(uint8_t(code));
    Serial.print(": ");
    Serial.println(message);
  }
}

void blinkError() {
  uint8_t pin = controls.statusLed > 0 ? controls.statusLed : DEFAULT_STATUS_LED_PIN;
  pinMode(pin, OUTPUT);
  uint32_t phase = millis() % (1200 + (uint32_t(errorCode) * 260));
  bool on = phase < uint32_t(errorCode) * 260 && (phase % 260) < 100;
  digitalWrite(pin, on ? HIGH : LOW);
}

uint16_t readLe16(const uint8_t* bytes) {
  return uint16_t(bytes[0]) | (uint16_t(bytes[1]) << 8);
}

uint32_t readLe32(const uint8_t* bytes) {
  return uint32_t(bytes[0]) |
         (uint32_t(bytes[1]) << 8) |
         (uint32_t(bytes[2]) << 16) |
         (uint32_t(bytes[3]) << 24);
}

uint16_t clampPixels(int value) {
  if (value <= 0) return 0;
  if (value > LW_MAX_PIXELS) return LW_MAX_PIXELS;
  return uint16_t(value);
}

float clampUnit(float value) {
  if (isnan(value)) return 0.0f;
  if (value < 0.0f) return 0.0f;
  if (value > 1.0f) return 1.0f;
  return value;
}

void startWiringProbation(bool bootedCandidate) {
  if (!bootedCandidate || !ledOutputsReady) return;
  wiringProbationActive = true;
  wiringProbationDeadlineMs = millis() + LW_WIRING_PROBATION_MS;
}

void showWiringProbationFrame() {
  fill_solid(leds, totalPixels, CRGB::Black);
  for (uint8_t index = 0; index < outputCount; index++) {
    const OutputConfig& output = outputs[index];
    if (!output.enabled || output.pixels == 0 || output.start >= totalPixels) continue;
    const uint16_t count = min<uint16_t>(output.pixels, totalPixels - output.start);
    fill_solid(leds + output.start, count, CRGB(0, 40, 0));
    leds[output.start] = CRGB::Blue;
    leds[output.start + count - 1] = CRGB::Red;
  }
  showLeds(115);
}

void rollbackCandidateBeforeRestart(const char* reason) {
  WiringSafetyStatus status = getRuntimeWiringSafetyStatus();
  String message;
  if (!rollbackCandidateRuntimeConfig(status.activationId, message)) {
    wiringProbationActive = false;
    fail(ERROR_CONFIG, message.c_str());
    return;
  }
  wiringProbationActive = false;
  if (Serial) {
    Serial.print("Wiring candidate rolled back: ");
    Serial.println(reason);
  }
  delay(150);
  ESP.restart();
}

// ---- Runtime control API (called by LightweaverWeb endpoints) ----

// Apply a closure to one zone (when targetId matches) or all zones (when
// targetId is empty AND syncZones is true, OR when there's only one zone).
// Returns the number of zones actually touched.
template <typename Fn>
uint8_t applyToZones(const String& targetId, Fn fn) {
  uint8_t touched = 0;
  if (targetId.length() > 0) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      if (runtimeConfig.zones[i].id == targetId) {
        fn(runtimeConfig.zones[i]);
        touched++;
        break;
      }
    }
    return touched;
  }
  // No target: when sync is on, broadcast. When sync is off, only zone 0.
  if (runtimeConfig.syncZones || runtimeConfig.zoneCount == 1) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      fn(runtimeConfig.zones[i]);
      touched++;
    }
  } else if (runtimeConfig.zoneCount > 0) {
    fn(runtimeConfig.zones[0]);
    touched = 1;
  }
  return touched;
}

bool runtimeControlTargetExists(const String& targetId) {
  if (targetId.length() == 0) return runtimeConfig.zoneCount > 0;
  for (uint8_t index = 0; index < runtimeConfig.zoneCount; index++) {
    if (runtimeConfig.zones[index].id == targetId) return true;
  }
  return false;
}

bool zoneAffectsOutput(const ZoneConfig& zone, const OutputConfig& output) {
  uint32_t outputStart = output.start;
  uint32_t outputEnd = outputStart + output.pixels;
  for (uint8_t rangeIndex = 0; rangeIndex < zone.rangeCount; rangeIndex++) {
    uint32_t rangeStart = zone.ranges[rangeIndex].start;
    uint32_t rangeEnd = rangeStart + zone.ranges[rangeIndex].count;
    if (rangeStart < outputEnd && outputStart < rangeEnd) return true;
  }
  return false;
}

bool runtimeOutputAffectedByCommand(uint8_t outputIndex,
                                    const String& targetId,
                                    bool syncZones,
                                    ProvisioningOutputScope scope) {
  if (outputIndex >= outputCount || outputs[outputIndex].pixels == 0 ||
      scope == ProvisioningOutputScope::None) return false;
  if (scope == ProvisioningOutputScope::AllOutputs) return true;
  bool targetSpecified = targetId.length() > 0;
  uint8_t targetZoneIndex = 0;
  bool targetFound = !targetSpecified;
  for (uint8_t index = 0; index < runtimeConfig.zoneCount; index++) {
    if (runtimeConfig.zones[index].id == targetId) {
      targetZoneIndex = index;
      targetFound = true;
      break;
    }
  }
  if (!targetFound) return false;
  for (uint8_t zoneIndex = 0; zoneIndex < runtimeConfig.zoneCount; zoneIndex++) {
    if (provisioningZoneSelected(
            zoneIndex, targetSpecified, targetZoneIndex, syncZones) &&
        zoneAffectsOutput(runtimeConfig.zones[zoneIndex], outputs[outputIndex])) {
      return true;
    }
  }
  return false;
}

uint8_t runtimeAffectedOutputCount(const String& targetId,
                                   bool syncZones,
                                   ProvisioningOutputScope scope) {
  uint8_t affected = 0;
  for (uint8_t outputIndex = 0; outputIndex < outputCount; outputIndex++) {
    if (runtimeOutputAffectedByCommand(outputIndex, targetId, syncZones, scope)) affected++;
  }
  return affected;
}

String runtimeAffectedOutputId(const String& targetId,
                               bool syncZones,
                               ProvisioningOutputScope scope,
                               uint8_t affectedIndex) {
  uint8_t found = 0;
  for (uint8_t outputIndex = 0; outputIndex < outputCount; outputIndex++) {
    if (runtimeOutputAffectedByCommand(outputIndex, targetId, syncZones, scope) &&
        found++ == affectedIndex) return outputs[outputIndex].id;
  }
  return String("");
}

uint32_t runtimeAdvanceStateRevision() {
  cardStateRevision = cardStateRevision == UINT32_MAX ? 1 : cardStateRevision + 1;
  return cardStateRevision;
}

uint32_t runtimeStateRevision() { return cardStateRevision; }

void runtimeSetBrightness(float value01) {
  if (value01 < 0.02f) value01 = 0.02f;
  if (value01 > 1.0f) value01 = 1.0f;
  manualBrightness = value01;
}

void runtimeSetSpeed(float speed) {
  if (speed < 0.05f) speed = 0.05f;
  if (speed > 3.0f) speed = 3.0f;
  manualSpeed = speed;
  applyToZones("", [&](ZoneConfig& z) { z.speed = speed; });
}

void runtimeSetHueShift(int16_t shift) {
  if (shift < -128) shift = -128;
  if (shift > 128) shift = 128;
  manualHueShift = shift;
  applyToZones("", [&](ZoneConfig& z) { z.hueShift = shift; });
}

void runtimeSetBlackout(bool on) {
  if (on == blackedOut) {
    applyToZones("", [&](ZoneConfig& z) { z.blackout = on; });
    return;
  }
  if (on) {
    fadeTo(0.0f, looks[currentLookIndex].fadeOutMs);
    clearPhysicalLeds();
    blackedOut = true;
  } else {
    blackedOut = false;
    fadeTo(1.0f, looks[currentLookIndex].fadeInMs);
  }
  applyToZones("", [&](ZoneConfig& z) { z.blackout = on; });
}

// Zone-targeted variants. Empty targetId broadcasts under sync rules.
void runtimeSetBrightnessZ(const String& targetId, float value01) {
  if (value01 < 0.02f) value01 = 0.02f;
  if (value01 > 1.0f) value01 = 1.0f;
  applyToZones(targetId, [&](ZoneConfig& z) { z.brightness = value01; });
}

void runtimeSetSpeedZ(const String& targetId, float speed) {
  if (speed < 0.05f) speed = 0.05f;
  if (speed > 3.0f) speed = 3.0f;
  if (targetId.length() == 0) manualSpeed = speed;
  applyToZones(targetId, [&](ZoneConfig& z) { z.speed = speed; });
}

void runtimeSetHueShiftZ(const String& targetId, int16_t shift) {
  if (shift < -128) shift = -128;
  if (shift > 128) shift = 128;
  if (targetId.length() == 0) manualHueShift = shift;
  applyToZones(targetId, [&](ZoneConfig& z) { z.hueShift = shift; });
}

void runtimeSetBlackoutZ(const String& targetId, bool on) {
  if (targetId.length() == 0) {
    runtimeSetBlackout(on);
    return;
  }
  applyToZones(targetId, [&](ZoneConfig& z) { z.blackout = on; });
}

bool runtimeCanStepPattern(int8_t direction) {
  if (!provisioningLookStepChangesSelection(lookCount, currentLookIndex, direction)) return false;
  uint8_t targetIndex = direction > 0
      ? (currentLookIndex + 1) % lookCount
      : (currentLookIndex + lookCount - 1) % lookCount;
  return isLoadedLookRenderable(looks[targetIndex], false);
}

void clearPreparedPatternSelection(bool closePreparedFile) {
  if (closePreparedFile && preparedPatternSelection.sequence.file) {
    preparedPatternSelection.sequence.file.close();
  }
  preparedPatternSelection = PreparedPatternSelection();
}

bool runtimePrepareStepPattern(int8_t direction) {
  clearPreparedPatternSelection();
  if (!provisioningLookStepChangesSelection(lookCount, currentLookIndex, direction)) return false;
  uint8_t targetIndex = direction > 0
      ? (currentLookIndex + 1) % lookCount
      : (currentLookIndex + lookCount - 1) % lookCount;
  if (!prepareLookForSelection(
          looks[targetIndex], false, preparedPatternSelection.sequence)) {
    clearPreparedPatternSelection();
    return false;
  }
  preparedPatternSelection.kind = PreparedPatternSelectionKind::GlobalLook;
  preparedPatternSelection.lookIndex = targetIndex;
  return true;
}

void runtimeNextPattern() {
  selectLook(currentLookIndex + 1);
}

void runtimePreviousPattern() {
  selectLook(currentLookIndex == 0 ? lookCount - 1 : currentLookIndex - 1);
}

bool runtimeSelectPatternById(const String& id) {
  const LookConfig* look = findLookByExactId(id);
  if (look) {
    return selectLookInstant(static_cast<int>(look - looks));
  }
  if (isSupportedCompiledPattern(id)) {
    uint8_t applied = applyToZones("", [&](ZoneConfig& z) { z.patternId = id; });
    selectLookTuning("");
    activePatternId = applied == runtimeConfig.zoneCount ? id : String("");
    return applied > 0;
  }
  look = findLookByPresetAlias(id);
  if (!look) return false;
  return selectLookInstant(static_cast<int>(look - looks));
}

// Validate the complete pattern target without changing visible state. The web
// control transaction calls this before applying sync, color, or brightness so
// a section removed by a newer wiring config cannot leave a partial preview.
bool runtimeCanSelectPatternByIdZ(const String& targetId, const String& patternId) {
  if (patternId.length() == 0 || runtimeConfig.zoneCount == 0) return false;
  bool zoneTargeted = targetId.length() > 0;
  const LookConfig* look = zoneTargeted && isSupportedCompiledPattern(patternId)
    ? nullptr
    : findLookByExactId(patternId);
  if (!look && !isSupportedCompiledPattern(patternId) && !zoneTargeted) {
    look = findLookByPresetAlias(patternId);
  }
  if (look) {
    if (!isLoadedLookRenderable(*look, zoneTargeted)) return false;
  } else if (!isSupportedCompiledPattern(patternId)) {
    return false;
  }
  if (targetId.length() == 0) return true;
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (runtimeConfig.zones[i].id == targetId) return true;
  }
  return false;
}

bool runtimePreparePatternByIdZ(const String& targetId, const String& patternId) {
  clearPreparedPatternSelection();
  if (!runtimeCanSelectPatternByIdZ(targetId, patternId)) return false;

  preparedPatternSelection.targetId = targetId;
  preparedPatternSelection.patternId = patternId;
  if (targetId.length() > 0) {
    preparedPatternSelection.kind = PreparedPatternSelectionKind::ZonePattern;
    return true;
  }

  const LookConfig* look = findLookByExactId(patternId);
  if (look) {
    if (!prepareLookForSelection(
            *look, false, preparedPatternSelection.sequence)) {
      clearPreparedPatternSelection();
      return false;
    }
    preparedPatternSelection.kind = PreparedPatternSelectionKind::GlobalLook;
    preparedPatternSelection.lookIndex = static_cast<uint8_t>(look - looks);
    return true;
  }

  if (isSupportedCompiledPattern(patternId)) {
    preparedPatternSelection.kind =
        PreparedPatternSelectionKind::GlobalCompiledPattern;
    return true;
  }

  look = findLookByPresetAlias(patternId);
  if (!look ||
      !prepareLookForSelection(*look, false, preparedPatternSelection.sequence)) {
    clearPreparedPatternSelection();
    return false;
  }
  preparedPatternSelection.kind = PreparedPatternSelectionKind::GlobalLook;
  preparedPatternSelection.lookIndex = static_cast<uint8_t>(look - looks);
  return true;
}

bool runtimeCommitPreparedPatternSelection() {
  bool applied = false;
  switch (preparedPatternSelection.kind) {
    case PreparedPatternSelectionKind::GlobalLook:
      applied = applyPreparedLookInstant(
          preparedPatternSelection.lookIndex,
          &preparedPatternSelection.sequence);
      break;
    case PreparedPatternSelectionKind::GlobalCompiledPattern:
      {
      uint8_t affected = applyToZones("", [&](ZoneConfig& z) {
        z.patternId = preparedPatternSelection.patternId;
      });
      applied = affected > 0;
      selectLookTuning("");
      activePatternId = affected == runtimeConfig.zoneCount
          ? preparedPatternSelection.patternId : String("");
      }
      break;
    case PreparedPatternSelectionKind::ZonePattern:
      applied = applyToZones(
          preparedPatternSelection.targetId,
          [&](ZoneConfig& z) {
            z.patternId = preparedPatternSelection.patternId;
          }) > 0;
      selectLookTuning("");
      activePatternId = String("");
      if (applied && runtimeConfig.zoneCount == 1) {
        activePatternId = runtimeConfig.zones[0].patternId;
      }
      break;
    case PreparedPatternSelectionKind::None:
      break;
  }
  clearPreparedPatternSelection(!applied);
  return applied;
}

void runtimeDiscardPreparedPatternSelection() {
  clearPreparedPatternSelection();
}

bool runtimePatternAffectsAllOutputs(const String& targetId, const String& patternId) {
  if (targetId.length() > 0) return false;
  const LookConfig* look = findLookByExactId(patternId);
  if (look && isLoadedLookRenderable(*look, false)) return true;
  if (isSupportedCompiledPattern(patternId)) return false;
  look = findLookByPresetAlias(patternId);
  return look && isLoadedLookRenderable(*look, false);
}

// Zone-targeted pattern selection. Used by the per-zone designer flow.
bool runtimeSelectPatternByIdZ(const String& targetId, const String& patternId) {
  return runtimePreparePatternByIdZ(targetId, patternId) &&
      runtimeCommitPreparedPatternSelection();
}

String runtimeCurrentPatternId() { return activePatternId; }

void runtimeTriggerIdentify() {
  identifyActive = true;
  identifyStartedAt = millis();
}

float runtimeGetBrightness() { return manualBrightness; }
float runtimeGetBrightnessZ(const String& targetId) {
  if (runtimeConfig.zoneCount == 0) return manualBrightness;
  if (targetId.length() > 0) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      if (runtimeConfig.zones[i].id == targetId) return runtimeConfig.zones[i].brightness;
    }
  }
  return runtimeConfig.zones[0].brightness;
}
float runtimeGetSpeed() { return manualSpeed; }
int16_t runtimeGetHueShift() { return manualHueShift; }
bool runtimeIsBlackedOut() { return blackedOut; }

bool runtimeWriteHttpFrame(uint16_t startPixel, const uint8_t* rgb,
                           size_t pixelCount, bool physicalOrder) {
  if (!rgb || !pixelCount || !leds || startPixel >= allocatedPixels ||
      pixelCount > static_cast<size_t>(allocatedPixels - startPixel)) return false;
  const FrameSource source = physicalOrder ? FRAME_HTTP_PHYSICAL : FRAME_HTTP;
  if (!frameSourceClaim(source)) return false;
  for (size_t index = 0; index < pixelCount; index++) {
    const size_t source = index * 3;
    leds[startPixel + index] = CRGB(rgb[source], rgb[source + 1], rgb[source + 2]);
  }
  frameSourceMarkExternal(source);
  return true;
}

String runtimeNetworkIdentity() {
  String identity = runtimeConfig.activeTransport == WIFI_TRANSPORT_STATION
      ? "station:" : "access-point:";
  identity += runtimeConfig.activeIp;
  identity += ":";
  identity += runtimeConfig.activeHostname;
  identity += ":";
  identity += String(runtimeConfig.wifiRuntime.connectivity.generation);
  return identity;
}

uint32_t runtimeWiringProbationRemainingMs() {
  if (!wiringProbationActive) return 0;
  int32_t remaining = int32_t(wiringProbationDeadlineMs - millis());
  return remaining > 0 ? static_cast<uint32_t>(remaining) : 0;
}

void initializeBootIdentity() {
  char value[32] = {};
  snprintf(value, sizeof(value), "boot-%08lx-%012llx",
           static_cast<unsigned long>(esp_random()),
           static_cast<unsigned long long>(ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL));
  bootId = value;
}

// True while any look of the running project plays this recording. Built-in
// memory never clears a recording this returns true for.
bool runtimeSequenceFileInUse(const String& file) {
  // The position table the running project names is never cleared either.
  if (runtimeConfig.shapeMapSha.length() &&
      file == String("/positions/") + runtimeConfig.shapeMapSha + ".lwpos") return true;
  for (uint8_t index = 0; index < lookCount; index++) {
    if (looks[index].mode == "sequence" && looks[index].file == file) return true;
  }
  return false;
}

String runtimeCardId() {
  char cardId[16] = {};
  snprintf(cardId, sizeof(cardId), "lw-%012llx",
           static_cast<unsigned long long>(ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL));
  return String(cardId);
}

String runtimeBootId() { return bootId; }

// Transitions that can genuinely contradict or corrupt what the strip is
// showing: a pending restart, safe/discovery mode, an unconfirmed wiring
// change. These block local playback as well as configuration.
bool runtimeLocalTransitionPending() {
  if (restartTransitionPending || runtimeSafeMode || safeDiscoveryMode ||
      wiringProbationActive || runtimeRecoveryAfterRestartPending() ||
      lightweaverFirmwareUpdateActive()) {
    return true;
  }
  WiringSafetyStatus safety = getRuntimeWiringSafetyStatus();
  return safety.discoveryActive ||
         safety.candidateState == WIRING_CANDIDATE_BOOTING ||
         safety.candidateState == WIRING_CANDIDATE_AWAITING_CONFIRMATION;
}

// Adds the WiFi transport transitions. Configuration, wiring, and credential
// mutations still require a settled network; playback does not.
bool runtimeTransitionPending() {
  return runtimeLocalTransitionPending() || wifiTransitionPending;
}

ProvisioningPhase runtimeReportedProvisioningPhase() {
  if (errorCode != ERROR_NONE || runtimeTransitionPending()) {
    return ProvisioningPhase::Recovering;
  }
  return runtimeConfig.runtimePhase;
}

const char* runtimeProvisioningPhase() {
  return provisioningPhaseLabel(runtimeReportedProvisioningPhase());
}

bool runtimeOutputReady() {
  return runtimeProjectOutputReady();
}
bool runtimeProjectOutputReady() {
  return provisioningOutputReady(ledOutputsReady, outputCount);
}
bool runtimeOutputDriverReady() { return ledOutputsReady; }
uint16_t runtimeAllocatedPixelCapacity() { return allocatedPixels; }
const char* runtimeOutputInitializationCode() { return outputInitializationCode; }
const char* runtimeOutputInitializationMessage() { return outputInitializationMessage; }
bool runtimeConfigValid() { return runtimeConfig.configValid; }
bool runtimeKnownGoodProject() { return runtimeConfig.knownGoodProject; }
// Mirrors the flag /api/wiring/status already reports as the 'safe-mode' state,
// so the two can never disagree about whether a project is still sitting unread
// in NVS. See the contract note in LightweaverRuntimeApi.h.
bool runtimeSafeModeActive() { return runtimeSafeMode; }

// Point the blank-card beacon at ONE port so the owner can ask "is my strip on
// 18?" instead of waiting for 18 to come round in the sweep. Returns false for a
// GPIO this card cannot drive or that a control has claimed, so Studio can grey
// that port out rather than showing a button that silently does nothing.
//
// Only meaningful in beacon mode. A configured card drives its real outputs at
// full length through the ordinary frame path and does not need this.
bool runtimeBeaconPinPort(uint8_t gpio, uint16_t& litPixels) {
  litPixels = 0;
  if (!factoryBeaconMode || !ledOutputsReady) return false;
  for (uint8_t step = 0; step < factoryBeaconStepCount; step++) {
    if (LW_APPROVED_OUTPUT_GPIOS[factoryBeaconSteps[step]] != gpio) continue;
    factoryBeaconPinnedStep = step;
    factoryBeaconPinExpiresAtMs = millis() + LW_FACTORY_BEACON_PIN_HOLD_MS;
    litPixels = LW_FACTORY_BEACON_PIXEL_LIMIT;
    return true;
  }
  return false;
}

// Hand the card back to the sweep the moment the grid closes, rather than
// leaving it pinned for the rest of the hold window.
void runtimeBeaconReleasePort() {
  factoryBeaconPinnedStep = UINT8_MAX;
  factoryBeaconPinExpiresAtMs = 0;
}

// Which ports this card can actually light right now, so Studio renders the
// real grid instead of guessing from its own contract copy. A control pin
// claims its GPIO, so the two cards need not agree on the same list.
bool runtimeBeaconPortsAvailable(uint8_t* gpios, uint8_t capacity, uint8_t& count) {
  count = 0;
  if (!factoryBeaconMode || !ledOutputsReady) return false;
  for (uint8_t step = 0; step < factoryBeaconStepCount && count < capacity; step++) {
    gpios[count++] = LW_APPROVED_OUTPUT_GPIOS[factoryBeaconSteps[step]];
  }
  return true;
}

void runtimeApplySavedConfig() {
  loadSavedLookTuning(runtimeConfig);
  selectLookTuning("");
  // handleConfigPost and loop run on the same Arduino task, so the complete
  // mirror + lookup replacement finishes before another frame can render.
  applyRuntimeConfig(runtimeConfig);
  if (lookCount == 0) currentLookIndex = 0;
  else if (currentLookIndex >= lookCount) currentLookIndex = findStartupLook();
}

bool readinessFor(bool transitionPending) {
  bool blocking = transitionPending || errorCode != ERROR_NONE;
  ProvisioningReadinessInputs inputs;
  inputs.phase = blocking
      ? ProvisioningPhase::Recovering
      : runtimeConfig.runtimePhase;
  inputs.configValid = runtimeConfig.configValid;
  inputs.knownGoodProject = runtimeConfig.knownGoodProject;
  inputs.webServing = webRuntimeServing;
  inputs.outputReady = runtimeOutputReady();
  inputs.transitionPending = blocking;
  return provisioningCommandReady(inputs);
}

// An update needs healthy readable storage, including explicitly empty storage.
bool runtimeFirmwareUpdateReady() {
  FirmwareUpdateReadinessInputs inputs;
  inputs.phase = runtimeConfig.runtimePhase;
  inputs.configValid = runtimeConfig.configValid;
  inputs.knownGoodProject = runtimeConfig.knownGoodProject;
  inputs.storageKnownBlank = runtimeStorageKnownBlank;
  inputs.storageReadable = lightweaverProjectRepository().available();
  inputs.projectHeadPresent = lightweaverProjectRepository().currentHead().length() > 0;
  inputs.safeMode = runtimeSafeMode;
  inputs.webServing = webRuntimeServing;
  inputs.outputDriverReady = runtimeOutputDriverReady();
  inputs.projectOutputReady = runtimeProjectOutputReady();
  inputs.transitionPending = runtimeTransitionPending() || errorCode != ERROR_NONE;
  return firmwareUpdateReady(inputs);
}

// Configuration and wiring mutations must wait for every transition.
bool runtimeCommandReady() {
  return readinessFor(runtimeTransitionPending());
}

// Governs pattern, brightness, and scene control. Playback is entirely on-card,
// so it stays safe while the radio reassociates or a streaming listener rebinds.
// Gating it on the WiFi transition is what made a lit, healthy card refuse its
// own visitor page after a restart or a router blip.
bool runtimePlaybackReady() {
  return readinessFor(runtimeLocalTransitionPending());
}

void runtimeMarkRestartPending() {
  restartTransitionPending = true;
  if (ledOutputsReady) clearPhysicalLeds();
}

void runtimeArmConfigRestartFallback() {
  configRestartFallbackState =
      lightweaver::armConfigRestartFallback(
          configRestartFallbackState, millis());
}

void runtimeSetWifiTransitionPending(bool pending) {
  wifiTransitionPending = pending;
}

void serializeKaleidoscopeMappings(JsonArray target, const RuntimeConfig& config) {
  for (uint8_t index = 0; index < config.kaleidoscopeMappingCount; index++) {
    const KaleidoscopeMappingConfig& mapping = config.kaleidoscopeMappings[index];
    JsonObject object = target.add<JsonObject>();
    object["id"] = mapping.id;
    object["zoneId"] = mapping.zoneId;
    object["pixelCount"] = mapping.pixelCount;
    object["pointCount"] = mapping.pointCount;
    object["startLed"] = mapping.startLed;
    JsonArray offsets = object["offsets"].to<JsonArray>();
    for (uint16_t point = 0; point < mapping.pointCount; point++) {
      offsets.add(config.kaleidoscopeOffsets[mapping.pointPoolStart + point]);
    }
    JsonArray spans = object["spans"].to<JsonArray>();
    for (uint8_t spanIndex = 0; spanIndex < mapping.spanCount; spanIndex++) {
      const KaleidoscopeSpan& span = mapping.spans[spanIndex];
      JsonObject spanObject = spans.add<JsonObject>();
      spanObject["start"] = span.start;
      spanObject["count"] = span.count;
      spanObject["sourceStart"] = span.sourceStart;
      spanObject["sourceStep"] = span.sourceStep;
    }
  }
}

String runtimeFirmwareInfo() {
  JsonDocument doc(lwPsramJsonAllocator());
  doc["app"] = "Lightweaver";
  doc["cardId"] = runtimeCardId();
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
  // Same field, same meaning as /api/status: the exact reason the project
  // repository is (or isn't) usable, set once at boot by
  // LightweaverProjectRepository::begin().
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
  doc["configValid"] = runtimeConfigValid();
  doc["knownGoodProject"] = runtimeKnownGoodProject();
  doc["provisionalSetup"] = runtimeConfig.provisionalProject;
  // Tells a blank-looking card that is merely UNREAD apart from one that is
  // genuinely empty. Studio gates the discovery config write on that difference.
  doc["safeMode"] = runtimeSafeModeActive();
  doc["configSchemaVersion"] = LW_CONFIG_SCHEMA_VERSION;
  doc["capabilitiesVersion"] = LW_CAPABILITIES_VERSION;
  writeOutputTopologyCapabilities(doc["capabilities"]["outputTopology"].to<JsonObject>());
  doc["capabilities"]["nativeRenderArm"] = 1;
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
  doc["build"] = __DATE__ " " __TIME__;
  doc["pixels"] = totalPixels;
  doc["piece"]["id"] = runtimeConfig.pieceId;
  doc["piece"]["name"] = runtimeConfig.pieceName;
  doc["projectRevision"] = runtimeConfig.projectRevision;
  doc["projectFingerprint"] = runtimeConfig.projectFingerprint;
  doc["productionJobId"] = runtimeConfig.productionJobId;
  doc["productionJobDigest"] = runtimeConfig.productionJobDigest;
  doc["wiringRevision"] = runtimeConfig.wiringRevision;
  doc["wiringDigest"] = runtimeConfig.wiringDigest;
  doc["ledType"] = runtimeConfig.ledType;
  doc["led"]["brightnessLimit"] = runtimeConfig.brightnessLimit;
  doc["maxMilliamps"] = runtimeConfig.maxMilliamps;
  doc["estimatedFullWhiteMilliamps"] = lightweaverFullWhiteMilliamps(totalPixels);
  doc["limitedFullWhiteMilliamps"] =
      lightweaverLimitedMilliamps(totalPixels, runtimeConfig.maxMilliamps);
  doc["lookCount"] = lookCount;
  doc["runtimeSource"] = runtimeConfig.source == SOURCE_SD ? "sd" : runtimeConfig.source == SOURCE_NVS ? "internal-flash" : "defaults";
  doc["resetReason"] = static_cast<uint8_t>(esp_reset_reason());
  doc["wiringProbation"]["active"] = wiringProbationActive;
  doc["wiringProbation"]["remainingMs"] = runtimeWiringProbationRemainingMs();
  doc["limits"]["pixels"] = LW_MAX_PIXELS;
  doc["limits"]["outputs"] = LW_MAX_OUTPUTS;
  doc["limits"]["looks"] = LW_MAX_LOOKS;
  doc["limits"]["zones"] = LW_MAX_ZONES;
  doc["limits"]["zoneSets"] = LW_MAX_ZONE_SETS;
  doc["limits"]["rangesPerZone"] = LW_MAX_RANGES_PER_ZONE;
  doc["limits"]["configStorageBytes"] = runtimeConfigStorageLimitBytes();
  doc["limits"]["configStore"] = runtimeConfigStoreName();
  doc["freeHeap"] = ESP.getFreeHeap();
  doc["rssi"] = WiFi.RSSI();
  doc["wifi"]["ip"] = runtimeConfig.activeIp;
  doc["wifi"]["hostname"] = runtimeConfig.activeHostname;
  doc["wifi"]["transport"] =
      runtimeConfig.activeTransport == WIFI_TRANSPORT_STATION ? "station" : "ap";
  // Never serialize the WiFi password into this (unauthenticated) response —
  // the saved network name and boolean hints support reconnect without disclosure.
  doc["wifi"]["configured"] = runtimeConfig.wifi.ssid.length() > 0;
  doc["wifi"]["ssid"] = runtimeConfig.wifi.ssid;
  doc["wifi"]["savedPasswordAvailable"] = runtimeConfig.wifi.password.length() > 0;
  serializeKaleidoscopeMappings(
      doc["kaleidoscopeMappings"].to<JsonArray>(), runtimeConfig);
  JsonArray outputArray = doc["outputs"].to<JsonArray>();
  for (uint8_t i = 0; i < outputCount; i++) {
    JsonObject output = outputArray.add<JsonObject>();
    output["id"] = outputs[i].id;
    output["pin"] = outputs[i].pin;
    output["pixels"] = outputs[i].pixels;
    JsonArray segments = output["segments"].to<JsonArray>();
    for (uint8_t segmentIndex = 0; segmentIndex < outputs[i].segmentCount; segmentIndex++) {
      JsonObject segment = segments.add<JsonObject>();
      segment["id"] = outputs[i].segments[segmentIndex].id;
      segment["count"] = outputs[i].segments[segmentIndex].count;
      segment["direction"] = outputs[i].segments[segmentIndex].reversed ? "reverse" : "forward";
    }
    output["gpio"] = outputs[i].pin;
    output["count"] = outputs[i].pixels;
  }
  int altPress = effectiveEncoderPressAltPin(controls);
  doc["controls"]["encoder"]["a"] = controls.encoderA;
  doc["controls"]["encoder"]["b"] = controls.encoderB;
  doc["controls"]["encoder"]["press"] = controls.encoderPress;
  doc["controls"]["encoder"]["configuredAlternatePress"] = controls.encoderPressAlt;
  doc["controls"]["encoder"]["effectiveAlternatePress"] = effectiveEncoderPressAltPin(controls);
  doc["controls"]["encoder"]["rotateDirection"] = controls.rotateDirection;
  doc["controls"]["encoder"]["brightnessStep"] = controls.brightnessStep;
  doc["controls"]["encoder"]["aLow"] = pinIsPressed(controls.encoderA);
  doc["controls"]["encoder"]["bLow"] = pinIsPressed(controls.encoderB);
  doc["controls"]["encoder"]["pressPressed"] = pinIsPressed(controls.encoderPress);
  doc["controls"]["encoder"]["alternatePressPressed"] = pinIsPressed(altPress);
  doc["controls"]["previous"] = controls.previous;
  doc["controls"]["next"] = controls.next;
  doc["controls"]["blackout"] = controls.blackout;
  doc["controls"]["statusLed"] = controls.statusLed;
  doc["controls"]["previousPressed"] = pinIsPressed(controls.previous);
  doc["controls"]["nextPressed"] = pinIsPressed(controls.next);
  doc["controls"]["blackoutPressed"] = pinIsPressed(controls.blackout);
  doc["controls"]["brightnessAnalog"] = controls.brightness;
  doc["controls"]["manualBrightness"] = manualBrightness;
  doc["controls"]["lastEvent"] = controlEventLabel(lastControlEvent);
  doc["controls"]["lastEventAtMs"] = lastControlEventAt;
  JsonObject counts = doc["controls"]["eventCounts"].to<JsonObject>();
  counts["next"] = controlEventCounts[CONTROL_NEXT_LOOK];
  counts["previous"] = controlEventCounts[CONTROL_PREVIOUS_LOOK];
  counts["blackout"] = controlEventCounts[CONTROL_BLACKOUT];
  counts["brighter"] = controlEventCounts[CONTROL_BRIGHTER];
  counts["dimmer"] = controlEventCounts[CONTROL_DIMMER];
  doc["capabilities"]["outputColor"] = 1;
  doc["capabilities"]["physicalFrameOrder"]["version"] = 1;
  doc["outputColor"]["contract"] = 1;
  doc["outputColor"]["colorOrder"] = ledColorOrder;
  doc["outputColor"]["gammaEnabled"] = outputColorPipeline.gammaEnabled();
  doc["outputColor"]["gammaValue"] = outputColorPipeline.gammaValue();
  doc["outputColor"]["calibration"]["red"] = outputColorPipeline.redBalance();
  doc["outputColor"]["calibration"]["green"] = outputColorPipeline.greenBalance();
  doc["outputColor"]["calibration"]["blue"] = outputColorPipeline.blueBalance();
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
  String out;
  serializeJson(doc, out);
  return out;
}

String runtimeFirmwareUpdateStatusJson() {
  return lightweaverFirmwareUpdateStatusJson();
}

FactoryResetResult runtimeFactoryReset() {
  FactoryResetResult result;
  runtimeMarkRestartPending();
  bool sdMounted = SD.begin(LW_SD_CS);
  bool sdConfigExists = sdMounted && SD.exists(LW_FACTORY_CONFIG_PATH);
  bool staleRecoveryExists = sdMounted && SD.exists(LW_FACTORY_RESET_RECOVERY_PATH);
  bool sdConfigStaged = false;
  if (sdMounted && staleRecoveryExists && sdConfigExists) {
    if (!SD.remove(LW_FACTORY_RESET_RECOVERY_PATH)) {
      restartTransitionPending = false;
      result.message = "sd stale reset recovery cleanup failed; remove /lightweaver.reset-recovery.json or retry";
      return result;
    }
  } else if (sdMounted && staleRecoveryExists) {
    // A power loss may leave the only recoverable project under the inert
    // backup name. Keep it staged so an NVS failure can restore active boot.
    sdConfigStaged = true;
    sdConfigExists = true;
  }

  if (sdMounted && sdConfigExists && !sdConfigStaged) {
    sdConfigStaged = SD.rename(
        LW_FACTORY_CONFIG_PATH, LW_FACTORY_RESET_RECOVERY_PATH);
    if (!sdConfigStaged) {
      restartTransitionPending = false;
      result.message = "sd config staging rename failed; factory reset not started";
      return result;
    }
  }

  // The playable project lives in /lw-config slot files since firmware 1.4.0,
  // outside NVS. They go first: once NVS is erased the slot pointers are gone
  // and slot 0 is read as live, so a file left behind would bring the old
  // project back. If they cannot be removed nothing else is erased.
  String configFilesMessage;
  if (!clearRuntimeConfigFiles(configFilesMessage)) {
    bool sdRestored = !sdConfigStaged || (sdMounted && SD.rename(
        LW_FACTORY_RESET_RECOVERY_PATH, LW_FACTORY_CONFIG_PATH));
    restartTransitionPending = false;
    result.message = configFilesMessage + (sdRestored
        ? "; factory reset not started"
        : "; sd restore failed; config remains at /lightweaver.reset-recovery.json; recover manually");
    return result;
  }

  Preferences prefs;
  bool nvsCleared = false;
  if (prefs.begin("lightweaver", false)) {
    nvsCleared = prefs.clear();
    prefs.end();
  }
  if (!nvsCleared) {
    bool sdRestored = !sdConfigStaged || (sdMounted && SD.rename(
        LW_FACTORY_RESET_RECOVERY_PATH, LW_FACTORY_CONFIG_PATH));
    restartTransitionPending = false;
    result.message = sdRestored
        ? "nvs erase failed; sd config restored; factory reset not completed"
        : "nvs erase failed and sd restore failed; config remains at /lightweaver.reset-recovery.json; recover manually";
    return result;
  }

  if (!sdMounted) {
    String suppressionMessage;
    if (!suppressSdProjectAutorunAfterFactoryReset(suppressionMessage)) {
      restartTransitionPending = false;
      result.message = String("nvs erased but ") + suppressionMessage +
          "; factory reset cannot safely complete";
      return result;
    }
  }

  bool sdConfigRemoved = !sdConfigStaged || (sdMounted && SD.remove(LW_FACTORY_RESET_RECOVERY_PATH));
  if (!sdConfigRemoved) {
    restartTransitionPending = false;
    result.accepted = true;
    result.pendingVerification = true;
    result.message = "nvs erased; optional sd cleanup remains at /lightweaver.reset-recovery.json; it is not auto-loaded; remove manually";
    return result;
  }
  if (!provisioningFactoryResetMayComplete(nvsCleared, sdConfigRemoved)) {
    restartTransitionPending = false;
    result.message = "factory reset verification failed after storage cleanup";
    return result;
  }
  result.accepted = true;
  result.pendingVerification = true;
  result.message = sdMounted
      ? "factory storage erased; reboot pending verification"
      : "nvs erased; sd cleanup unavailable; reboot pending verification";
  return result;
}

bool runtimeFinalizeFactoryResetRadio(String& message) {
  bool credentialsErased = WiFi.eraseAP();
  bool radioDisabled = WiFi.mode(WIFI_OFF);
  bool ok = credentialsErased && radioDisabled;
  message = ok
      ? "sdk wifi erased and radio disabled"
      : "sdk wifi erase or radio shutdown failed; reboot status must verify reset";
  return ok;
}

// Wipe only the WiFi key. Keeps piece name, hostname, and pattern config.
// Card reboots into AP setup mode for new WiFi credentials.
void runtimeResetWifi() {
  runtimeMarkRestartPending();
  Preferences prefs;
  if (prefs.begin("lightweaver", false)) {
    prefs.remove("wifi");
    // The owner asked for no saved Wi-Fi: a kept previous network must not come
    // back at the next boot. Same literal as NVS_WIFI_PREVIOUS_KEY.
    prefs.remove("wifiPrev");
    prefs.end();
  }
  delay(200);
  ESP.restart();
}

// Clears the saved project/wiring while KEEPING WiFi credentials, hostname,
// and any owner rename — the non-destructive way out of a stranded
// bench-discovery project that /api/factory-reset (which wipes WiFi) is not.
// The web handler reboots after acknowledging; the next boot lands in factory
// phase on the same network.
bool runtimeClearProject(String& message) {
  runtimeMarkRestartPending();
  if (!clearRuntimeProjectStorage(message)) {
    restartTransitionPending = false;
    return false;
  }
  return true;
}

bool runtimeRename(const String& newPieceName, const String& newHostname, String& message) {
  Preferences prefs;
  if (!prefs.begin("lightweaver", false)) {
    message = "nvs unavailable";
    return false;
  }
  if (newHostname.length()) {
    // Edit the saved record so renaming does not start a new Wi-Fi handoff.
    JsonDocument doc;
    if (prefs.isKey("wifi")) {
      const String savedWifi = prefs.getString("wifi", "");
      if (deserializeJson(doc, savedWifi) || !doc.is<JsonObject>()) {
        prefs.end();
        message = "saved wifi settings could not be read";
        return false;
      }
    } else {
      doc["ssid"] = runtimeConfig.wifi.ssid;
      doc["password"] = runtimeConfig.wifi.password;
    }
    doc["hostname"] = newHostname;
    String serialized;
    if (doc.overflowed() || serializeJson(doc, serialized) != measureJson(doc) ||
        prefs.putString("wifi", serialized) != serialized.length()) {
      prefs.end();
      message = "wifi hostname could not be saved";
      return false;
    }
    runtimeConfig.wifi.hostname = newHostname;
  }
  if (newPieceName.length()) {
    if (prefs.putString("pieceName", newPieceName) != newPieceName.length()) {
      prefs.end();
      message = "piece name could not be saved";
      return false;
    }
    runtimeConfig.pieceName = newPieceName;
    pieceName = newPieceName;
  }
  prefs.end();
  message = "saved";
  return true;
}

void runtimeSetCustomHue(uint8_t hue) {
  customHue = hue;
  applyToZones("", [&](ZoneConfig& z) { z.customHue = hue; });
}
void runtimeSetCustomSaturation(uint8_t sat) {
  customSaturation = sat;
  applyToZones("", [&](ZoneConfig& z) { z.customSaturation = sat; });
}
void runtimeSetCustomBreathe(bool on) {
  customBreathe = on;
  applyToZones("", [&](ZoneConfig& z) { z.customBreathe = on; });
}
void runtimeSetCustomDrift(bool on) {
  customDrift = on;
  applyToZones("", [&](ZoneConfig& z) { z.customDrift = on; });
}
void runtimeSetCustomHueZ(const String& targetId, uint8_t hue) {
  if (targetId.length() == 0) customHue = hue;
  applyToZones(targetId, [&](ZoneConfig& z) { z.customHue = hue; });
}
void runtimeSetCustomSaturationZ(const String& targetId, uint8_t sat) {
  if (targetId.length() == 0) customSaturation = sat;
  applyToZones(targetId, [&](ZoneConfig& z) { z.customSaturation = sat; });
}
void runtimeSetCustomBreatheZ(const String& targetId, bool on) {
  if (targetId.length() == 0) customBreathe = on;
  applyToZones(targetId, [&](ZoneConfig& z) { z.customBreathe = on; });
}
void runtimeSetBreatheSettingsZ(const String& targetId, uint8_t lowerPct, uint8_t upperPct, uint8_t cycleSeconds) {
  if (targetId.length() == 0) { breatheLowerPct = lowerPct; breatheUpperPct = upperPct; breatheCycleSeconds = cycleSeconds; }
  applyToZones(targetId, [&](ZoneConfig& z) { z.breatheLowerPct = lowerPct; z.breatheUpperPct = upperPct; z.breatheCycleSeconds = cycleSeconds; });
}
uint8_t runtimeGetBreatheLowerPct() { return breatheLowerPct; }
uint8_t runtimeGetBreatheUpperPct() { return breatheUpperPct; }
uint8_t runtimeGetBreatheCycleSeconds() { return breatheCycleSeconds; }
uint8_t runtimeGetBreatheLowerPctZ(const String& targetId) {
  if (targetId.length() > 0) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      if (runtimeConfig.zones[i].id == targetId) return runtimeConfig.zones[i].breatheLowerPct;
    }
  }
  return runtimeConfig.zoneCount > 0 ? runtimeConfig.zones[0].breatheLowerPct : breatheLowerPct;
}
uint8_t runtimeGetBreatheUpperPctZ(const String& targetId) {
  if (targetId.length() > 0) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      if (runtimeConfig.zones[i].id == targetId) return runtimeConfig.zones[i].breatheUpperPct;
    }
  }
  return runtimeConfig.zoneCount > 0 ? runtimeConfig.zones[0].breatheUpperPct : breatheUpperPct;
}
uint8_t runtimeGetBreatheCycleSecondsZ(const String& targetId) {
  if (targetId.length() > 0) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      if (runtimeConfig.zones[i].id == targetId) return runtimeConfig.zones[i].breatheCycleSeconds;
    }
  }
  return runtimeConfig.zoneCount > 0 ? runtimeConfig.zones[0].breatheCycleSeconds : breatheCycleSeconds;
}
void runtimeSetCustomDriftZ(const String& targetId, bool on) {
  if (targetId.length() == 0) customDrift = on;
  applyToZones(targetId, [&](ZoneConfig& z) { z.customDrift = on; });
}
uint8_t runtimeGetCustomHue() { return customHue; }
uint8_t runtimeGetCustomSaturation() { return customSaturation; }
bool runtimeGetCustomBreathe() { return customBreathe; }
bool runtimeGetCustomBreatheZ(const String& targetId) {
  if (targetId.length() > 0) {
    for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
      if (runtimeConfig.zones[i].id == targetId) return runtimeConfig.zones[i].customBreathe;
    }
  }
  return runtimeConfig.zoneCount > 0 ? runtimeConfig.zones[0].customBreathe : customBreathe;
}
bool runtimeGetCustomDrift() { return customDrift; }

void runtimeSetLedColorOrder(const String& order) {
  String normalized = order;
  normalized.toUpperCase();
  if (!isValidLedColorOrder(normalized)) return;
  ledColorOrder = normalized;
  runtimeConfig.ledColorOrder = normalized;
}

void runtimeSetTransientOutputCalibration(const OutputColorConfig& config) {
  outputColorPipeline.setTransientCalibration(config);
}

void runtimeClearTransientOutputCalibration() {
  outputColorPipeline.clearTransientCalibration();
}

bool runtimeHasTransientOutputCalibration() {
  return outputColorPipeline.hasTransientCalibration();
}

OutputColorConfig runtimeGetTransientOutputCalibration() {
  return outputColorPipeline.transientCalibration();
}
bool runtimeCanSetLedColorOrder(const String& order) {
  String normalized = order;
  normalized.toUpperCase();
  return isValidLedColorOrder(normalized);
}
String runtimeGetLedColorOrder() { return ledColorOrder; }

void runtimeSetSyncZones(bool on) { runtimeConfig.syncZones = on; }
bool runtimeGetSyncZones() { return runtimeConfig.syncZones; }

void runtimeSetDriftRange(uint8_t lo, uint8_t hi) {
  driftHueMin = lo;
  driftHueMax = hi;
  applyToZones("", [&](ZoneConfig& z) { z.driftHueMin = lo; z.driftHueMax = hi; });
}
void runtimeSetDriftRangeZ(const String& targetId, uint8_t lo, uint8_t hi) {
  if (targetId.length() == 0) { driftHueMin = lo; driftHueMax = hi; }
  applyToZones(targetId, [&](ZoneConfig& z) { z.driftHueMin = lo; z.driftHueMax = hi; });
}
uint8_t runtimeGetDriftHueMin() { return driftHueMin; }
uint8_t runtimeGetDriftHueMax() { return driftHueMax; }

// ---- Live-look resume record: capture, persist, restore ----
uint32_t runtimeLookTuningSession() { return lookTuningSession; }
bool runtimeLookTuningAvailable() {
  return lookCount && tuningInstalledLook && activePatternId == looks[currentLookIndex].id &&
      !runtimeIsStreaming();
}
bool runtimeLookTuningMotionAvailable() {
  return runtimeLookTuningAvailable() && looks[currentLookIndex].mode != "sequence";
}
LookTuning runtimeLookTuning() {
  LookTuning tuning = liveLookTuning;
  tuning.speedScale = lookTuningSpeedRange().clamp(tuning.speedScale);
  return tuning;
}
bool runtimeSetLookTuning(const LookTuning& tuning) {
  if (!runtimeLookTuningAvailable()) return false;
  liveLookTuning = tuning;
  liveLookTuning.speedScale = lookTuningSpeedRange().clamp(tuning.speedScale);
  return true;
}
void runtimeWriteLookTuning(JsonObject out) {
  const bool motion = runtimeLookTuningMotionAvailable();
  const auto range = lookTuningSpeedRange();
  LookTuning saved = savedLookTuning(runtimeConfig, activePatternId);
  saved.speedScale = range.clamp(saved.speedScale);
  out["patternId"] = activePatternId;
  out["session"] = lookTuningSession;
  out["revision"] = savedLookTuningRevision(runtimeConfig, activePatternId);
  out["motion"] = motion;
  out["speedMin"] = range.min;
  out["speedMax"] = range.max;
  encodeLookTuning(runtimeLookTuning(), out["live"].to<JsonObject>());
  encodeLookTuning(saved, out["saved"].to<JsonObject>());
}
bool runtimePlaylistPlaying() { return playlistPlaying; }

// ---- Playlist sequencing: resolve, cross-fade, tick, control verbs ----
// See PlaylistConfig in LightweaverTypes.h for the persisted project-JSON
// block and the playlist state globals above for the live play state.

bool runtimePlaylistConfigured() {
  return runtimeConfig.playlist.enabled && runtimeConfig.playlist.entryCount > 0;
}

// Mirrors runtimeSelectPatternById()'s resolution order (installed look id,
// then compiled pattern, then preset alias) but — unlike
// runtimeSelectPatternById()/selectLookInstant()/applyPreparedLookInstant()
// — deliberately does NOT force fadeScale to 1.0f when the resolved target
// is an installed look. applyPreparedLookInstant() does that because it is
// meant to be instant; the playlist's caller (playlistAdvanceToIndex(),
// below) is mid cross-fade and owns fadeScale for the duration of it, so
// snapping it here would pop the new look in at full brightness instead of
// letting the fade-up leg carry it there smoothly.
bool playlistSelectPatternById(const String& id) {
  const LookConfig* look = findLookByExactId(id);
  if (!look) look = isSupportedCompiledPattern(id) ? nullptr : findLookByPresetAlias(id);
  if (look) {
    uint8_t nextIndex = static_cast<uint8_t>(look - looks);
    PreparedSequence prepared;
    if (!prepareLookForSelection(looks[nextIndex], false, prepared)) return false;
    if (looks[nextIndex].mode == "sequence" && !isPreparedSequenceReady(prepared)) return false;
    closeSequence();
    currentLookIndex = nextIndex;
    blackedOut = false;
    if (!startLook(currentLookIndex, &prepared)) return false;
    showLeds();
    return true;
  }
  if (isSupportedCompiledPattern(id)) {
    uint8_t applied = applyToZones("", [&](ZoneConfig& z) { z.patternId = id; });
    selectLookTuning("");
    activePatternId = applied == runtimeConfig.zoneCount ? id : String("");
    return applied > 0;
  }
  return false;
}

// Cross-fades from whatever is currently showing to playlist.entries[
// targetIndex] over playlist.fadeMs, split evenly across a fade-down-to-
// LW_PLAYLIST_CROSSFADE_FLOOR leg and a fade-up-to-1.0 leg (see that
// constant's comment for why this never touches true black). Always leaves
// the strip at full brightness on return, whether or not the target
// resolved — a resolution failure recovers to full brightness on the
// PREVIOUS pattern rather than leaving the strip dim. Returns false (and
// leaves entryIndex/entryStartedAtMs untouched) when the target's patternId
// does not currently resolve to anything playable — the contract's "unknown
// ids are skipped at play time" — so the caller can try the next entry.
bool playlistAdvanceToIndex(uint8_t targetIndex) {
  if (targetIndex >= runtimeConfig.playlist.entryCount) return false;
  uint16_t fadeMs = runtimeConfig.playlist.fadeMs;
  uint16_t halfFade = static_cast<uint16_t>(fadeMs / 2);
  const String patternId = runtimeConfig.playlist.entries[targetIndex].patternId;
  fadeTo(LW_PLAYLIST_CROSSFADE_FLOOR, halfFade);
  bool applied = playlistSelectPatternById(patternId);
  fadeTo(1.0f, halfFade);
  if (!applied) return false;
  playlistEntryIndex = targetIndex;
  playlistEntryStartedAtMs = millis();
  return true;
}

// play: start or resume. If the currently active look matches one of the
// configured entries, resumes from that entry with a full dwell starting
// now; otherwise starts from entry 0 (an immediate cross-fade there).
bool runtimePlaylistPlay() {
  if (!runtimePlaylistConfigured()) return false;
  if (playlistPlaying) return true;
  playlistPlaying = true;
  uint8_t resumeIndex = 0;
  bool matchedCurrent = false;
  if (lookCount) {
    for (uint8_t i = 0; i < runtimeConfig.playlist.entryCount; i++) {
      if (runtimeConfig.playlist.entries[i].patternId == looks[currentLookIndex].id) {
        resumeIndex = i;
        matchedCurrent = true;
        break;
      }
    }
  }
  if (matchedCurrent) {
    playlistEntryIndex = resumeIndex;
    playlistEntryStartedAtMs = millis();
  } else if (!playlistAdvanceToIndex(0)) {
    // Entry 0 itself didn't resolve; leave entryIndex at 0 with the dwell
    // clock already expired so the next runtimeServicePlaylist() tick's
    // skip-forward loop finds the first entry that does.
    playlistEntryIndex = 0;
    playlistEntryStartedAtMs = millis() - (static_cast<uint32_t>(
        runtimeConfig.playlist.entries[0].dwellSeconds) * 1000UL);
  }
  return true;
}

// pause: stop advancing, keep the current look. Never fails once a playlist
// is configured — pausing an already-paused playlist is a no-op success.
bool runtimePlaylistPause() {
  if (!runtimePlaylistConfigured()) return false;
  if (playlistPlaying) {
    playlistPlaying = false;
  }
  return true;
}

// Manual look change elsewhere (rotary dial, or a non-playlist /api/control
// patternId|next|previous — see the call sites) pauses the playlist: the
// owner's hand wins. A no-op when the playlist isn't configured or isn't
// currently playing.
void playlistPauseForManualChange() {
  if (playlistPlaying) {
    playlistPlaying = false;
  }
}

// next/previous: jump to the neighbouring entry and restart its dwell. Play
// state (playing/paused) is deliberately left unchanged — see the contract.
bool runtimePlaylistNext() {
  if (!runtimePlaylistConfigured()) return false;
  uint8_t n = runtimeConfig.playlist.entryCount;
  return playlistAdvanceToIndex(static_cast<uint8_t>((playlistEntryIndex + 1) % n));
}

bool runtimePlaylistPrevious() {
  if (!runtimePlaylistConfigured()) return false;
  uint8_t n = runtimeConfig.playlist.entryCount;
  return playlistAdvanceToIndex(static_cast<uint8_t>((playlistEntryIndex + n - 1) % n));
}

String runtimePlaylistStatusJson() {
  bool configured = runtimePlaylistConfigured();
  uint8_t entryCount = configured ? runtimeConfig.playlist.entryCount : 0;
  uint8_t idx = (entryCount && playlistEntryIndex < entryCount) ? playlistEntryIndex : 0;
  uint32_t remainingMs = 0;
  if (configured && playlistPlaying) {
    uint32_t dwellMs = static_cast<uint32_t>(runtimeConfig.playlist.entries[idx].dwellSeconds) * 1000UL;
    uint32_t deadline = playlistEntryStartedAtMs + dwellMs;
    int32_t remaining = int32_t(deadline - millis());
    remainingMs = remaining > 0 ? static_cast<uint32_t>(remaining) : 0;
  }
  JsonDocument doc(lwPsramJsonAllocator());
  doc["configured"] = configured;
  doc["playing"] = configured && playlistPlaying;
  doc["entryIndex"] = configured ? idx : 0;
  doc["entryCount"] = entryCount;
  doc["patternId"] = (configured && entryCount) ? runtimeConfig.playlist.entries[idx].patternId : String("");
  doc["remainingSeconds"] = remainingMs / 1000UL;
  String out;
  serializeJson(doc, out);
  return out;
}

// Called once per loop() tick (see loop() below), never from the render
// path. Advances the playlist when the current entry's dwell has elapsed.
// Tries up to entryCount neighbouring entries so a run of currently-
// unresolvable patternIds cannot wedge playback — each candidate is
// pre-checked with runtimeCanSelectPatternByIdZ() (no fade) before
// committing to a cross-fade, so a bad id costs nothing visible. If every
// entry fails to resolve this pass, the strip is untouched (still showing
// the last good pattern, full brightness) and the dwell window is pushed out
// so this does not re-scan every single tick.
void runtimeServicePlaylist() {
  if (!runtimePlaylistConfigured() || !playlistPlaying) return;
  uint8_t entryCount = runtimeConfig.playlist.entryCount;
  if (playlistEntryIndex >= entryCount) playlistEntryIndex = 0;
  uint32_t dwellMs = static_cast<uint32_t>(runtimeConfig.playlist.entries[playlistEntryIndex].dwellSeconds) * 1000UL;
  uint32_t deadline = playlistEntryStartedAtMs + dwellMs;
  if (int32_t(deadline - millis()) > 0) return;  // dwell not yet elapsed

  uint8_t candidate = playlistEntryIndex;
  for (uint8_t attempts = 0; attempts < entryCount; attempts++) {
    candidate = static_cast<uint8_t>((candidate + 1) % entryCount);
    const String& pid = runtimeConfig.playlist.entries[candidate].patternId;
    if (runtimeCanSelectPatternByIdZ("", pid) && playlistAdvanceToIndex(candidate)) return;
  }
  playlistEntryStartedAtMs = millis();
}

// ---- Frame-source state surfaced to the web/runtime layer ----
bool runtimeIsStreaming() { return frameSourceIsStreaming(); }

// GET /api/frame. Reads the logical canvas (leds[], after zone mirrors and
// before brightness, gamma, colour order, power limit or the physical output
// permutation), so Studio can compare it with what its own compile predicts.
// Web handlers and loop() run on the same Arduino task (handleLightweaverWeb()
// is called from loop()), so no render can interleave with this copy and a
// fade, which blocks that task, is never half-way through one.
// Header, little-endian, LW_FRAME_READBACK_HEADER_BYTES = 20:
//   0  "LWF1"            4  flags: 1 streaming, 2 blackout, 4 sequence, 8 mid-fade
//   5  look index        6  zone set      7  fade scale 0..255
//   8  u16 total pixels  10 u16 start     12 u16 count
//   14 u32 millis        18 u16 output frame counter (low 16 bits)
uint16_t runtimeFrameReadbackPixelTotal() { return leds ? totalPixels : 0; }

void runtimeWriteFrameReadback(uint16_t start, uint16_t count, uint8_t* buffer) {
  const uint32_t now = millis();
  buffer[0] = 'L'; buffer[1] = 'W'; buffer[2] = 'F'; buffer[3] = '1';
  uint8_t flags = 0;
  if (frameSourceIsStreaming()) flags |= 0x01;
  if (blackedOut) flags |= 0x02;
  if (sequenceOpen) flags |= 0x04;
  if (fadeScale < 0.999f) flags |= 0x08;
  buffer[4] = flags;
  buffer[5] = currentLookIndex;
  buffer[6] = activeZoneSet;
  buffer[7] = static_cast<uint8_t>(constrain(int(fadeScale * 255.0f + 0.5f), 0, 255));
  buffer[8] = totalPixels & 0xFF;  buffer[9] = (totalPixels >> 8) & 0xFF;
  buffer[10] = start & 0xFF;       buffer[11] = (start >> 8) & 0xFF;
  buffer[12] = count & 0xFF;       buffer[13] = (count >> 8) & 0xFF;
  buffer[14] = now & 0xFF;         buffer[15] = (now >> 8) & 0xFF;
  buffer[16] = (now >> 16) & 0xFF; buffer[17] = (now >> 24) & 0xFF;
  buffer[18] = outputFrameCounter & 0xFF;
  buffer[19] = (outputFrameCounter >> 8) & 0xFF;
  uint8_t* out = buffer + LW_FRAME_READBACK_HEADER_BYTES;
  for (uint16_t i = 0; i < count; i++) {
    const CRGB& pixel = leds[start + i];
    *out++ = pixel.r;
    *out++ = pixel.g;
    *out++ = pixel.b;
  }
}
uint8_t runtimeFrameSource() { return uint8_t(frameSourceActive()); }
void runtimeCancelStream() { frameSourceCancelStream(); }
bool runtimeCanArmNativeZone(const String& zoneId, bool armed) {
  if (!runtimeConfig.provisionalProject || zoneId.length() == 0) return false;
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (runtimeConfig.zones[i].id != zoneId) continue;
    if (!armed) return true;
    return lookCount > 0 && nativeArmSafeToEnable(
        true, runtimeOutputReady(), runtimeConfig.maxMilliampsExplicit,
        ledMaxMilliamps, looks[currentLookIndex].brightness,
        runtimeConfig.zones[i].brightness);
  }
  return false;
}
void runtimeArmNativeZone(const String& zoneId, bool armed) {
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (runtimeConfig.zones[i].id != zoneId) continue;
    provisionalNativeArmedZones = nativeArmSetZone(
        provisionalNativeArmedZones, i, armed);
    if (armed) {
      blackedOut = false;
      runtimeConfig.zones[i].blackout = false;
    }
    if (provisionalNativeArmedZones == 0) fadeScale = 0.0f;
    else fadeScale = 1.0f;
    return;
  }
}
bool runtimeNativeZoneArmed(const String& zoneId) {
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    if (runtimeConfig.zones[i].id == zoneId)
      return nativeArmZoneVisible(runtimeConfig.provisionalProject,
                                  provisionalNativeArmedZones, i);
  }
  return false;
}
bool runtimeNativeRenderArmed() {
  return !runtimeConfig.provisionalProject || provisionalNativeArmedZones != 0;
}
float runtimeNativeFadeScale() { return fadeScale; }
uint16_t runtimeNativeArmedZoneMask() { return provisionalNativeArmedZones; }
uint8_t runtimeOutputRequestedBrightnessByte() { return lastRequestedOutputBrightnessByte; }
uint8_t runtimeOutputBrightnessByte() { return lastOutputBrightnessByte; }
float runtimeOutputBrightnessScale() { return float(lastOutputBrightnessByte) / 255.0f; }
bool runtimeOutputPowerLimited() { return outputPowerLimited; }
const char* runtimeOutputSourceClass() {
  return lastOutputSourceClass == OUTPUT_EXTERNAL ? "external" : "local";
}
bool runtimeOutputGammaEnabled() { return outputColorPipeline.gammaEnabled(); }
float runtimeOutputGammaValue() { return outputColorPipeline.gammaValue(); }
float runtimeOutputCalibrationRed() { return outputColorPipeline.redBalance(); }
float runtimeOutputCalibrationGreen() { return outputColorPipeline.greenBalance(); }
float runtimeOutputCalibrationBlue() { return outputColorPipeline.blueBalance(); }
uint16_t runtimeOutputMeasuredFps() { return measuredOutputFps; }

// The last full second of timing, beside measuredFps. Microseconds.
void runtimeReportOutputTiming(JsonObject lwOutput) {
  JsonObject timing = lwOutput["timing"].to<JsonObject>();
  const OutputTimingWindow& window = outputTimingPublished;
  timing["loopPassMeanUs"] = window.loopPasses ? window.loopPassSumUs / window.loopPasses : 0;
  timing["loopPassMaxUs"] = window.loopPassMaxUs;
  timing["showMaxUs"] = window.showMaxUs;
  if (sequenceOpen) {
    JsonObject sequence = timing["sequence"].to<JsonObject>();
    sequence["fps"] = sequenceFps;
    sequence["frames"] = sequenceFrameCount;
    sequence["shown"] = sequenceFramesShown;
    sequence["skipped"] = sequenceFramesSkipped;
    sequence["readMaxUs"] = window.sequenceReadMaxUs;
  }
}
bool runtimeOutputDithering() { return outputDithering; }

String runtimeWiringSafetyStatus() {
  String stored = runtimeWiringSafetyStatusJson();
  JsonDocument doc(lwPsramJsonAllocator());
  if (deserializeJson(doc, stored)) doc["ok"] = false;
  WiringSafetyStatus safety = getRuntimeWiringSafetyStatus();
  const char* state = runtimeSafeMode
      ? "safe-mode"
      : runtimeConfig.runtimePhase == ProvisioningPhase::Factory ? "factory" : "known-good";
  const char* nextStep = "stage-candidate";
  if (safety.candidateState == WIRING_CANDIDATE_STAGED) {
    state = "staged";
    nextStep = "activate";
  } else if (safety.candidateState == WIRING_CANDIDATE_BOOTING ||
             safety.candidateState == WIRING_CANDIDATE_AWAITING_CONFIRMATION) {
    state = "testing";
    nextStep = "confirm-or-rollback";
  }
  if (safety.discoveryActive) nextStep = "confirm-observed-pin-or-request-next-step";
  doc["state"] = state;
  doc["cardId"] = runtimeCardId();
  doc["firmwareVersion"] = LW_FIRMWARE_VERSION;
  doc["buildId"] = LW_BUILD_ID;
  doc["buildNumber"] = LW_BUILD_NUMBER;
  if (!safety.hasCandidate) {
    doc["projectRevision"] = runtimeConfig.projectRevision;
    doc["projectFingerprint"] = runtimeConfig.projectFingerprint;
    doc["productionJobId"] = runtimeConfig.productionJobId;
    doc["productionJobDigest"] = runtimeConfig.productionJobDigest;
    doc["wiringRevision"] = runtimeConfig.wiringRevision;
    doc["wiringDigest"] = runtimeConfig.wiringDigest;
    doc["maxMilliamps"] = runtimeConfig.maxMilliamps;
    doc["colorOrder"] = ledColorOrder;
  }
  doc["currentWiringRevision"] = runtimeConfig.wiringRevision;
  doc["currentWiringDigest"] = runtimeConfig.wiringDigest;
  doc["currentMaxMilliamps"] = runtimeConfig.maxMilliamps;
  doc["estimatedFullWhiteMilliamps"] = lightweaverFullWhiteMilliamps(totalPixels);
  doc["limitedFullWhiteMilliamps"] =
      lightweaverLimitedMilliamps(totalPixels, runtimeConfig.maxMilliamps);
  doc["testing"] = wiringProbationActive;
  uint32_t remaining = 0;
  if (wiringProbationActive && int32_t(wiringProbationDeadlineMs - millis()) > 0) {
    remaining = wiringProbationDeadlineMs - millis();
  }
  doc["remainingProbationMs"] = remaining;
  doc["nextStep"] = nextStep;
  doc["outputsReady"] = runtimeOutputReady();
  JsonArray currentOutputs = doc["currentOutputs"].to<JsonArray>();
  for (uint8_t i = 0; i < outputCount; i++) {
    JsonObject output = currentOutputs.add<JsonObject>();
    output["id"] = outputs[i].id;
    output["pin"] = outputs[i].pin;
    output["pixels"] = outputs[i].pixels;
    JsonArray segments = output["segments"].to<JsonArray>();
    for (uint8_t segmentIndex = 0; segmentIndex < outputs[i].segmentCount; segmentIndex++) {
      JsonObject segment = segments.add<JsonObject>();
      segment["id"] = outputs[i].segments[segmentIndex].id;
      segment["count"] = outputs[i].segments[segmentIndex].count;
      segment["direction"] = outputs[i].segments[segmentIndex].reversed ? "reverse" : "forward";
    }
  }
  if (safety.discoveryActive) {
    JsonObject discovery = doc["discovery"].to<JsonObject>();
    discovery["active"] = true;
    discovery["pin"] = factoryBeaconPinForStep(safety.discoveryBatchIndex);
    discovery["step"] = safety.discoveryBatchIndex;
    discovery["stepCount"] = LW_DISCOVERY_STEP_COUNT;
    discovery["brightnessLimit"] = LW_DISCOVERY_BRIGHTNESS;
    discovery["pixelLimit"] = LW_DISCOVERY_PIXELS_PER_OUTPUT;
    discovery["nextStep"] = (safety.discoveryBatchIndex + 1) % LW_DISCOVERY_STEP_COUNT;
  }
  String out;
  serializeJson(doc, out);
  return out;
}

bool runtimeActivateWiringCandidate(const String& activationId, String& message) {
  bool activated = activateStagedRuntimeConfig(activationId, message);
  if (activated) runtimeMarkRestartPending();
  return activated;
}

bool runtimeConfirmWiringCandidate(const String& activationId, String& message) {
  bool confirmed = confirmCandidateRuntimeConfig(activationId, message);
  if (confirmed) {
    wiringProbationActive = false;
    wiringProbationDeadlineMs = 0;
    runtimeConfig.configValid = true;
    runtimeConfig.knownGoodProject = true;
    runtimeConfig.runtimePhase = ProvisioningPhase::Ready;
  }
  return confirmed;
}

bool runtimeRollbackWiringCandidate(const String& activationId, String& message) {
  bool rolledBack = rollbackCandidateRuntimeConfig(activationId, message);
  if (rolledBack) {
    wiringProbationActive = false;
    wiringProbationDeadlineMs = 0;
  }
  return rolledBack;
}

String runtimeSafeDiscoveryOutput(uint8_t stepIndex) {
  JsonDocument doc;
  if (stepIndex >= LW_DISCOVERY_STEP_COUNT) {
    doc["ok"] = false;
    doc["error"] = "discovery step out of range";
  } else if (wiringProbationActive) {
    doc["ok"] = false;
    doc["error"] = "confirm or roll back the wiring candidate before discovery";
  } else {
    WiringSafetyStatus safety = getRuntimeWiringSafetyStatus();
    uint8_t pin = factoryBeaconPinForStep(stepIndex);
    if (safety.candidateState != WIRING_CANDIDATE_NONE || safety.hasCandidate) {
      doc["ok"] = false;
      doc["error"] = "confirm or roll back the wiring candidate before discovery";
    } else if (!discoveryPinAvailable(pin)) {
      doc["ok"] = false;
      doc["error"] = "the GPIO for this discovery step is assigned to a control";
    } else {
      String message;
      if (!setRuntimeWiringDiscoveryBatch(stepIndex, message)) {
        doc["ok"] = false;
        doc["error"] = message;
      } else {
        runtimeMarkRestartPending();
        doc["ok"] = true;
        doc["state"] = "rebooting-for-discovery";
        doc["pin"] = pin;
        doc["step"] = stepIndex;
        doc["stepCount"] = LW_DISCOVERY_STEP_COUNT;
        doc["brightnessLimit"] = LW_DISCOVERY_BRIGHTNESS;
        doc["pixelLimit"] = LW_DISCOVERY_PIXELS_PER_OUTPUT;
        doc["nextStep"] = (stepIndex + 1) % LW_DISCOVERY_STEP_COUNT;
        doc["requiresReboot"] = true;
        doc["requiresConfirmation"] = true;
        doc["persistsWiring"] = false;
      }
    }
    if (!(doc["ok"] | false)) {
      String out;
      serializeJson(doc, out);
      return out;
    }
  }
  String out;
  serializeJson(doc, out);
  return out;
}

bool runtimeStopSafeDiscovery(String& message) {
  bool stopped = clearRuntimeWiringDiscovery(message);
  if (stopped) runtimeMarkRestartPending();
  return stopped;
}

String runtimeRecoverLights(const String& patternId, float brightness, bool syncZones) {
  if (factoryBeaconMode) clearPhysicalLeds();
  String id = patternId.length() ? patternId : String("warm-white");
  bool isWhiteTestRecovery = id == "test-white" || id == "white";
  float visibleBrightness = brightness;
  if (!isWhiteTestRecovery && visibleBrightness < 0.65f) visibleBrightness = 0.65f;
  if (isWhiteTestRecovery && visibleBrightness < 0.20f) visibleBrightness = 0.20f;
  if (visibleBrightness > 1.0f) visibleBrightness = 1.0f;
  if (!isWhiteTestRecovery && brightnessLimit < 0.65f) brightnessLimit = 0.65f;

  recoveryPatternId = id;
  recoveryHoldUntilMs = millis() + 5000;
  recoveryBrightnessBypassUntilMs = millis() + 5000;
  frameSourceCancelStream();
  blackedOut = false;
  if (runtimeConfig.provisionalProject)
    provisionalNativeArmedZones = nativeArmAllZones(runtimeConfig.zoneCount);
  fadeScale = 1.0f;
  manualBrightness = visibleBrightness;
  manualSpeed = 1.0f;
  manualHueShift = 0;
  customBreathe = false;
  customDrift = false;
  runtimeConfig.syncZones = syncZones;

  if (lookCount) {
    looks[currentLookIndex].brightness = visibleBrightness;
  }

  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    ZoneConfig& zone = runtimeConfig.zones[i];
    zone.patternId = id;
    zone.brightness = visibleBrightness;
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
  selectLookTuning("");
  activePatternId = id;

  PatternModifiers mods;
  mods.speed = 1.0f;
  mods.customHue = 32;
  mods.customSaturation = 230;
  bool rendered = renderRecoveryPattern(id, leds, totalPixels, millis(), mods);
  if (!rendered && totalPixels > 0) {
    fill_solid(leds, totalPixels, CRGB(255, 220, 170));
  }

  uint8_t brightnessByte = computeBrightnessByte();
  if (!isWhiteTestRecovery && brightnessByte < 140) {
    brightnessLimit = 0.65f;
    manualBrightness = 1.0f;
    if (lookCount) looks[currentLookIndex].brightness = 1.0f;
    brightnessByte = computeBrightnessByte();
  }
  if (ledOutputsReady) showLeds(brightnessByte);

  uint16_t nonBlackPixels = 0;
  for (uint16_t i = 0; leds != nullptr && i < totalPixels && i < allocatedPixels; i++) {
    if (leds[i].r || leds[i].g || leds[i].b) nonBlackPixels++;
  }

  JsonDocument doc;
  doc["ok"] = true;
  // FastLED exposes no electrical acknowledgement from the strip. Report
  // exactly what firmware can prove: the command was accepted and a visible
  // frame was prepared/submitted to the configured output controllers.
  doc["accepted"] = true;
  doc["patternId"] = id;
  JsonObject diagnostics = doc["diagnostics"].to<JsonObject>();
  diagnostics["rendered"] = rendered;
  diagnostics["framePrepared"] = totalPixels > 0;
  diagnostics["frameSubmitted"] = ledOutputsReady;
  diagnostics["pixels"] = totalPixels;
  diagnostics["nonBlackPixels"] = nonBlackPixels;
  diagnostics["brightnessByte"] = brightnessByte;
  diagnostics["brightnessLimit"] = brightnessLimit;
  diagnostics["lookBrightness"] = lookCount ? looks[currentLookIndex].brightness : 0.0f;
  diagnostics["manualBrightness"] = manualBrightness;
  diagnostics["fadeScale"] = fadeScale;
  diagnostics["blackout"] = blackedOut;
  diagnostics["streaming"] = frameSourceIsStreaming();
  diagnostics["syncZones"] = runtimeConfig.syncZones;
  diagnostics["recoveryHoldMs"] = int32_t(recoveryHoldUntilMs - millis()) > 0 ? recoveryHoldUntilMs - millis() : 0;
  diagnostics["brightnessBypassMs"] = int32_t(recoveryBrightnessBypassUntilMs - millis()) > 0 ? recoveryBrightnessBypassUntilMs - millis() : 0;
  diagnostics["brightnessKnobPin"] = controls.brightness;
  diagnostics["brightnessKnob"] = readBrightnessKnob();
  // A boot whose pixel allocation failed reports zeros rather than reading
  // through a null buffer — this endpoint is exactly what an owner hits when
  // the card is unhealthy.
  const bool pixelsReadable = totalPixels && pixelBuffersReady();
  JsonObject logical = diagnostics["firstLogicalPixel"].to<JsonObject>();
  logical["r"] = pixelsReadable ? leds[0].r : 0;
  logical["g"] = pixelsReadable ? leds[0].g : 0;
  logical["b"] = pixelsReadable ? leds[0].b : 0;
  JsonObject physical = diagnostics["firstPhysicalPixel"].to<JsonObject>();
  physical["r"] = pixelsReadable ? physicalLeds[0].r : 0;
  physical["g"] = pixelsReadable ? physicalLeds[0].g : 0;
  physical["b"] = pixelsReadable ? physicalLeds[0].b : 0;
  JsonArray outputArray = diagnostics["outputs"].to<JsonArray>();
  for (uint8_t i = 0; i < outputCount; i++) {
    JsonObject output = outputArray.add<JsonObject>();
    output["id"] = outputs[i].id;
    output["pin"] = outputs[i].pin;
    output["pixels"] = outputs[i].pixels;
  }
  String out;
  serializeJson(doc, out);
  return out;
}

String runtimeZonesJson() {
  JsonDocument doc(lwPsramJsonAllocator());
  doc["syncZones"] = runtimeConfig.syncZones;
  // Which arrangement these zones are: 0 = the project's zones[], k = zoneSets[k-1].
  doc["zoneSet"] = activeZoneSet;
  doc["blackout"] = blackedOut;
  if (runtimeLookTuningAvailable()) runtimeWriteLookTuning(doc["lookTuning"].to<JsonObject>());
  serializeKaleidoscopeMappings(
      doc["kaleidoscopeMappings"].to<JsonArray>(), runtimeConfig);
  JsonArray arr = doc["zones"].to<JsonArray>();
  for (uint8_t i = 0; i < runtimeConfig.zoneCount; i++) {
    const ZoneConfig& z = runtimeConfig.zones[i];
    JsonObject obj = arr.add<JsonObject>();
    obj["id"] = z.id;
    obj["label"] = z.label;
    obj["patternId"] = z.patternId;
    obj["brightness"] = z.brightness;
    obj["speed"] = z.speed;
    obj["hueShift"] = z.hueShift;
    obj["customHue"] = z.customHue;
    obj["customSaturation"] = z.customSaturation;
    obj["customBreathe"] = z.customBreathe;
    obj["breatheLowerPct"] = z.breatheLowerPct;
    obj["breatheUpperPct"] = z.breatheUpperPct;
    obj["breatheCycleSeconds"] = z.breatheCycleSeconds;
    obj["customDrift"] = z.customDrift;
    obj["driftHueMin"] = z.driftHueMin;
    obj["driftHueMax"] = z.driftHueMax;
    obj["blackout"] = z.blackout;
    // Symmetry sides, as installed (a look may override mirroring while it
    // plays). Emitted only when set, so a project without sides reads back
    // byte-for-byte as it did before the feature existed.
    if (z.symmetryFlags & LW_ZONE_FLAG_CONTINUOUS) obj["continuous"] = true;
    if (lwZoneSourceOnly(z)) obj["sourceOnly"] = true;
    if (z.mirrorSource < runtimeConfig.zoneCount) {
      obj["mirrorOf"] = runtimeConfig.zones[z.mirrorSource].id;
      obj["mirrorFlip"] = (z.symmetryFlags & LW_ZONE_FLAG_MIRROR_FLIP) != 0;
    }
    JsonArray ranges = obj["ranges"].to<JsonArray>();
    for (uint8_t r = 0; r < z.rangeCount; r++) {
      JsonObject rng = ranges.add<JsonObject>();
      rng["start"] = z.ranges[r].start;
      rng["count"] = z.ranges[r].count;
    }
  }
  String out;
  serializeJson(doc, out);
  return out;
}
