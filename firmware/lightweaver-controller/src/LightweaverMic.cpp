#include "LightweaverMic.h"

#include <Arduino.h>
#include <driver/i2s.h>

#include "LightweaverMicBands.h"
#include "LightweaverSoundLevels.h"

namespace {

enum class MicRun : uint8_t { Off, PinsInUse, Failed, Running, Stopped };

constexpr i2s_port_t kMicPort = I2S_NUM_0;
constexpr uint32_t kMicTaskStack = 4096;

volatile MicRun micRun = MicRun::Off;
volatile uint8_t micPresence = static_cast<uint8_t>(lightweaver::MicPresence::Unknown);
// bass | mid << 8 | hi << 16 | sequence << 24; one aligned 32-bit store.
volatile uint32_t micPacked = 0;
uint8_t micLastSeq = 0;
TaskHandle_t micTask = nullptr;

bool pinTaken(const RuntimeConfig& config, int pin) {
  for (uint8_t i = 0; i < config.outputCount && i < LW_MAX_OUTPUTS; i++) {
    if (config.outputs[i].enabled && config.outputs[i].pin == pin) return true;
  }
  const ControlsConfig& c = config.controls;
  const int controls[] = {c.encoderA, c.encoderB, c.encoderPress, c.encoderPressAlt,
                          c.previous, c.next, c.blackout, c.brightness, c.statusLed};
  for (int used : controls) {
    if (used == pin) return true;
  }
  return false;
}

void micLoop(void*) {
  static lightweaver::MicBands bands;
  static int32_t words[lightweaver::kMicBlockFrames * 2];
  uint8_t seq = 0;
  for (;;) {
    size_t got = 0;
    const esp_err_t err = i2s_read(kMicPort, words, sizeof(words), &got, pdMS_TO_TICKS(200));
    if (err != ESP_OK || got < sizeof(words)) continue;
    const bool fresh = bands.process(words, lightweaver::kMicBlockFrames);
    micPresence = static_cast<uint8_t>(bands.presence);
    if (bands.presence == lightweaver::MicPresence::Absent) break;
    if (fresh && bands.presence == lightweaver::MicPresence::Present) {
      seq++;
      micPacked = static_cast<uint32_t>(bands.out[0]) | (static_cast<uint32_t>(bands.out[1]) << 8)
                  | (static_cast<uint32_t>(bands.out[2]) << 16) | (static_cast<uint32_t>(seq) << 24);
    }
  }
  // Nothing is wired: hand the pins and the CPU back.
  i2s_driver_uninstall(kMicPort);
  micRun = MicRun::Stopped;
  micTask = nullptr;
  vTaskDelete(nullptr);
}

}  // namespace

void lightweaverMicBegin(const RuntimeConfig& config) {
  if (micRun != MicRun::Off) return;
  if (pinTaken(config, LW_MIC_SCK_PIN) || pinTaken(config, LW_MIC_WS_PIN) || pinTaken(config, LW_MIC_SD_PIN)) {
    micRun = MicRun::PinsInUse;
    return;
  }
  i2s_config_t cfg = {};
  cfg.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_RX);
  cfg.sample_rate = lightweaver::kMicSampleRate;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.intr_alloc_flags = 0;
  cfg.dma_buf_count = 4;
  cfg.dma_buf_len = lightweaver::kMicBlockFrames;
  cfg.use_apll = false;
  if (i2s_driver_install(kMicPort, &cfg, 0, nullptr) != ESP_OK) {
    micRun = MicRun::Failed;
    return;
  }
  i2s_pin_config_t pins = {};
  pins.mck_io_num = I2S_PIN_NO_CHANGE;
  pins.bck_io_num = LW_MIC_SCK_PIN;
  pins.ws_io_num = LW_MIC_WS_PIN;
  pins.data_out_num = I2S_PIN_NO_CHANGE;
  pins.data_in_num = LW_MIC_SD_PIN;
  if (i2s_set_pin(kMicPort, &pins) != ESP_OK) {
    i2s_driver_uninstall(kMicPort);
    micRun = MicRun::Failed;
    return;
  }
  // An unwired data pin must read flat, not float into noise that looks like
  // a microphone.
  pinMode(LW_MIC_SD_PIN, INPUT_PULLDOWN);
  micRun = MicRun::Running;
  // Core 0, below the Wi-Fi tasks; the render loop runs on core 1.
  if (xTaskCreatePinnedToCore(micLoop, "lw-mic", kMicTaskStack, nullptr, 2, &micTask, 0) != pdPASS) {
    i2s_driver_uninstall(kMicPort);
    micTask = nullptr;
    micRun = MicRun::Failed;
  }
}

void lightweaverMicPoll(uint32_t nowMs) {
  if (micRun != MicRun::Running) return;
  const uint32_t packed = micPacked;
  const uint8_t seq = static_cast<uint8_t>(packed >> 24);
  if (packed == 0 || seq == micLastSeq) return;
  micLastSeq = seq;
  lightweaver::soundLevels().acceptMic(packed & 0xFF, (packed >> 8) & 0xFF, (packed >> 16) & 0xFF, nowMs);
}

const char* lightweaverMicStatusName() {
  switch (micRun) {
    case MicRun::Off: return "off";
    case MicRun::PinsInUse: return "pins-in-use";
    case MicRun::Failed: return "failed";
    case MicRun::Stopped: return "absent";
    case MicRun::Running:
    default:
      return lightweaver::micPresenceName(static_cast<lightweaver::MicPresence>(micPresence));
  }
}
