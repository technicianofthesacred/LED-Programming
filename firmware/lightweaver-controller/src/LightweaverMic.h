#pragma once

// The card's own microphone (capability cardMic). An INMP441 I2S module wired
// to GPIO 39 (SCK), 40 (WS) and 42 (SD), powered from 3.3 V. Optional: a card
// with no mic reports "absent" about two seconds after start-up and plays
// exactly as before.
//
// The mic only starts when none of its three pins is used by an LED output or
// a control in the saved project ("pins-in-use" otherwise). A project save
// restarts the card, so the check at start-up is enough.
//
// Levels are read on their own task and handed to the render loop through one
// 32-bit word, so the loop never waits on the microphone.

#include <stdint.h>

#include "LightweaverTypes.h"

constexpr uint8_t LW_MIC_SCK_PIN = 39;
constexpr uint8_t LW_MIC_WS_PIN = 40;
constexpr uint8_t LW_MIC_SD_PIN = 42;
constexpr int LW_CARD_MIC_VERSION = 1;

void lightweaverMicBegin(const RuntimeConfig& config);
// Call once per rendered frame before soundLevels().tick(): moves the newest
// mic levels into soundLevels().
void lightweaverMicPoll(uint32_t nowMs);
// "off", "pins-in-use", "failed", "starting", "listening" or "absent".
const char* lightweaverMicStatusName();
