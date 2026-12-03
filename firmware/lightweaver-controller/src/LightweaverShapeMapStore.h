#pragma once

// Loader service for the shape position table (LightweaverShapeMap.h). The
// file lives in the media store (/positions/<sha256>.lwpos); the loader is in
// LightweaverMedia.cpp, which owns the store and its hashing.

#include "LightweaverTypes.h"

// The running config changed: look for the table it names on the next service.
void lightweaverShapeMapConfigChanged();
// A position table finished uploading (hash already verified).
void lightweaverShapeMapFileCommitted(const char* sha);
// Call once per loop() pass.
void lightweaverShapeMapService(const RuntimeConfig& config);
