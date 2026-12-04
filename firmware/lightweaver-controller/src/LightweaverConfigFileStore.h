#pragma once

// The playable project ("runtime config") as a file per slot.
//
// Until firmware 1.4.0 each slot was an NVS blob (LightweaverProjectStore.h),
// capped at 3,968 bytes because the whole NVS partition is 20 KB. A slot now
// lives in the built-in filesystem the project repository already mounts:
//   slot 0 -> /lw-config/slot0.json      slot 1 -> /lw-config/slot1.json
// The slot pointers (kgSlot, cdSlot, prevSlot) and every small record stay in
// NVS; only the project bytes move.
//
// Read: when the file store is ready and the slot's file exists, the file
// wins. Otherwise the slot is read from NVS exactly as before, which is the
// migration path: a card updated over Wi-Fi keeps playing its NVS project, and
// its first save moves the project into a file.
//
// Write: the bytes go to /lw-config/slotN.tmp, which is closed, re-opened and
// compared byte for byte with the JSON, then renamed over the slot file. Only
// after the rename succeeds are the slot's NVS blob and legacy string removed.
//   power cut before the rename        -> the old project is intact
//   power cut after the rename, before
//   the NVS removal                    -> both exist, the file (newer) wins
// so a reader always sees one whole project, never a mixed one.
//
// Rename replaces the destination in one step: esp_littlefs maps rename() to
// lfs_rename(), which atomically replaces an existing file, and arduino-esp32's
// VFSImpl::rename does not refuse an existing destination.
// LightweaverProjectRepository::writeHeadAtomically already relies on the same
// behaviour for head.json. BENCH-VERIFY: save twice in a row on a card and
// confirm the second save replaces slotN.json (a failed rename answers
// "write failed; previous project remains intact"). Remove-then-rename is
// deliberately NOT used as a fallback: it would open a window in which the
// live slot holds no project at all.
//
// Marker: the first committed file write sets the NVS key cfgFileStore. When
// it is set and the file store is not mounted (a damaged filesystem, or a
// firmware-probation boot that may not format), the slots are "unavailable":
// reads return nothing, so the card boots in safe mode and says the project
// cannot be read, instead of booting as a blank card that has lost its
// project. Writes are refused in that state, because an NVS copy written now
// would be shadowed by the older file the moment the filesystem came back.
//
// Known limit (bench only): flashing OLDER firmware over USB and saving there
// writes NVS while the slot file stays. Back on this firmware the file wins and
// is stale. Wi-Fi firmware updates refuse downgrades, so an owner cannot reach
// this; a bench card that did should save once more on the new firmware.
//
// Templated on the filesystem type (fs::FS on the card) and the Preferences
// type so tests/config-file-store.cpp runs this exact code on a host model.

#include <Arduino.h>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <new>

#include "LightweaverProjectStore.h"

namespace lightweaver {

// Reported as capabilities.configFileStore. Studio reads it together with
// limits.configStorageBytes, which is the room a save has right now.
constexpr uint8_t kConfigFileStoreVersion = 1;

constexpr const char* CONFIG_FILE_DIR = "/lw-config";
// NVS key (at most 15 characters): set once a slot has been written as a file.
constexpr const char* CONFIG_FILE_MARKER_KEY = "cfgFileStore";

inline const char* configSlotPath(uint8_t slot) {
  return slot == 1 ? "/lw-config/slot1.json" : "/lw-config/slot0.json";
}
inline const char* configSlotTempPath(uint8_t slot) {
  return slot == 1 ? "/lw-config/slot1.tmp" : "/lw-config/slot0.tmp";
}

// Room a save has in the filesystem right now.
//
// A save writes the temp copy while the slot's current file and the other
// slot's file are still on flash, so the temp copy must fit in what is free.
// Its cost is counted in whole 4,096-byte blocks, each giving up 32 bytes
// (LittleFS keeps a few block pointers at the start of each data block; at
// 64 KiB a file needs at most 5 of them, 20 bytes, so 32 over-counts). On top
// of that 16 KiB is held back: the /lw-config directory's metadata pair (two
// blocks) on the first save, and two blocks of slack for the copy-on-write of
// the directory entries the rename touches. Never more than `capacity`.
constexpr size_t CONFIG_FILE_BLOCK_BYTES = 4096;
constexpr size_t CONFIG_FILE_BLOCK_USABLE_BYTES = CONFIG_FILE_BLOCK_BYTES - 32;
constexpr size_t CONFIG_FILE_MARGIN_BYTES = 4 * CONFIG_FILE_BLOCK_BYTES;

constexpr size_t configFileRoomBytes(size_t totalBytes, size_t usedBytes, size_t capacity) {
  return totalBytes <= usedBytes || totalBytes - usedBytes <= CONFIG_FILE_MARGIN_BYTES
      ? 0
      : (((totalBytes - usedBytes - CONFIG_FILE_MARGIN_BYTES) / CONFIG_FILE_BLOCK_BYTES) *
                     CONFIG_FILE_BLOCK_USABLE_BYTES < capacity
             ? ((totalBytes - usedBytes - CONFIG_FILE_MARGIN_BYTES) / CONFIG_FILE_BLOCK_BYTES) *
                   CONFIG_FILE_BLOCK_USABLE_BYTES
             : capacity);
}

enum class ConfigStoreMode : uint8_t { File, Nvs, Unavailable };

inline const char* configStoreModeName(ConfigStoreMode mode) {
  return mode == ConfigStoreMode::File ? "file"
       : mode == ConfigStoreMode::Nvs ? "nvs"
       : "unavailable";
}

// fs is nullptr while the file store is not mounted.
template <class Fs, class Prefs>
ConfigStoreMode configStoreMode(Fs* fs, Prefs& prefs) {
  if (fs) return ConfigStoreMode::File;
  return prefs.isKey(CONFIG_FILE_MARKER_KEY) ? ConfigStoreMode::Unavailable
                                             : ConfigStoreMode::Nvs;
}

template <class Fs>
bool configSlotFileExists(Fs& fs, uint8_t slot) {
  return fs.exists(configSlotPath(slot));
}

// An unreadable or short file reads as empty rather than falling back to NVS,
// which can only hold an older project (see the write order above).
template <class Fs>
String readConfigSlotFile(Fs& fs, uint8_t slot) {
  auto file = fs.open(configSlotPath(slot), "r");
  if (!file) return String("");
  const size_t length = file.size();
  if (!length) {
    file.close();
    return String("");
  }
  char* buffer = new (std::nothrow) char[length + 1];
  if (!buffer) {
    file.close();
    return String("");
  }
  size_t read = 0;
  while (read < length) {
    const size_t got = file.read(reinterpret_cast<uint8_t*>(buffer) + read, length - read);
    if (!got) break;
    read += got;
  }
  file.close();
  buffer[read == length ? length : 0] = '\0';
  String value(buffer);
  delete[] buffer;
  return value;
}

// True when the file at `path` holds exactly `length` bytes equal to `bytes`.
// Compared through a small stack buffer so a 64 KiB project needs no second
// heap copy.
template <class Fs>
bool configFileMatches(Fs& fs, const char* path, const char* bytes, size_t length) {
  auto file = fs.open(path, "r");
  if (!file) return false;
  bool same = file.size() == length;
  uint8_t chunk[256];
  size_t offset = 0;
  while (same && offset < length) {
    const size_t want = length - offset < sizeof(chunk) ? length - offset : sizeof(chunk);
    const size_t got = file.read(chunk, want);
    if (got != want || memcmp(chunk, bytes + offset, want) != 0) same = false;
    offset += got;
  }
  file.close();
  return same;
}

// Returns json.length() once the slot file holds the JSON, 0 when nothing
// changed (the slot keeps whatever it held before).
template <class Fs>
size_t writeConfigSlotFile(Fs& fs, uint8_t slot, const String& json) {
  const size_t length = json.length();
  if (!length) return 0;
  const char* temp = configSlotTempPath(slot);
  if (!fs.exists(CONFIG_FILE_DIR) && !fs.mkdir(CONFIG_FILE_DIR)) return 0;
  if (fs.exists(temp) && !fs.remove(temp)) return 0;
  {
    auto file = fs.open(temp, "w");
    if (!file) return 0;
    const size_t written = file.write(reinterpret_cast<const uint8_t*>(json.c_str()), length);
    file.close();
    if (written != length) {
      fs.remove(temp);
      return 0;
    }
  }
  if (!configFileMatches(fs, temp, json.c_str(), length)) {
    fs.remove(temp);
    return 0;
  }
  if (!fs.rename(temp, configSlotPath(slot))) {
    fs.remove(temp);
    return 0;
  }
  return length;
}

template <class Fs>
bool removeConfigSlotFile(Fs& fs, uint8_t slot) {
  bool ok = true;
  const char* temp = configSlotTempPath(slot);
  const char* path = configSlotPath(slot);
  if (fs.exists(temp) && !fs.remove(temp)) ok = false;
  if (fs.exists(path) && !fs.remove(path)) ok = false;
  return ok;
}

// ---- One slot, file store first, NVS behind it ----------------------------

template <class Fs, class Prefs>
String readSlotProject(Fs* fs, Prefs& prefs, uint8_t slot, const char* blobKey,
                       const char* stringKey) {
  switch (configStoreMode(fs, prefs)) {
    case ConfigStoreMode::File:
      if (configSlotFileExists(*fs, slot)) return readConfigSlotFile(*fs, slot);
      return readProject(prefs, blobKey, stringKey);
    case ConfigStoreMode::Nvs:
      return readProject(prefs, blobKey, stringKey);
    case ConfigStoreMode::Unavailable:
    default:
      return String("");
  }
}

// True when the slot's project lives in a file (so its NVS keys, if any, are
// shadowed and their types do not matter).
template <class Fs, class Prefs>
bool slotProjectInFile(Fs* fs, Prefs& prefs, uint8_t slot) {
  return configStoreMode(fs, prefs) == ConfigStoreMode::File && configSlotFileExists(*fs, slot);
}

// True when the slot holds a non-empty project, without reading a whole
// 64 KiB file just to measure it (the wiring safety status asks often).
template <class Fs, class Prefs>
bool slotProjectNonEmpty(Fs* fs, Prefs& prefs, uint8_t slot, const char* blobKey,
                         const char* stringKey) {
  if (slotProjectInFile(fs, prefs, slot)) {
    auto file = fs->open(configSlotPath(slot), "r");
    if (!file) return false;
    const bool nonEmpty = file.size() > 0;
    file.close();
    return nonEmpty;
  }
  return readSlotProject(fs, prefs, slot, blobKey, stringKey).length() > 0;
}

// Unavailable answers "stored": whatever the slot held is out of reach, and
// claiming it is absent would make a card that has a project boot as blank.
template <class Fs, class Prefs>
bool slotProjectStored(Fs* fs, Prefs& prefs, uint8_t slot, const char* blobKey,
                       const char* stringKey) {
  switch (configStoreMode(fs, prefs)) {
    case ConfigStoreMode::File:
      return configSlotFileExists(*fs, slot) || projectStored(prefs, blobKey, stringKey);
    case ConfigStoreMode::Nvs:
      return projectStored(prefs, blobKey, stringKey);
    case ConfigStoreMode::Unavailable:
    default:
      return true;
  }
}

// The same two answers for a caller that already knows whether the slot has a
// file (LightweaverStorage.cpp remembers it, so the render loop's polls do not
// touch the filesystem). Only meaningful while the file store is mounted.
template <class Prefs>
bool slotProjectStoredKnowingFile(bool fileExists, Prefs& prefs, const char* blobKey,
                                  const char* stringKey) {
  return fileExists || projectStored(prefs, blobKey, stringKey);
}
// A slot with no file is still read from NVS: the migration path.
template <class Prefs>
bool slotProjectNonEmptyWithoutFile(Prefs& prefs, const char* blobKey, const char* stringKey) {
  return readProject(prefs, blobKey, stringKey).length() > 0;
}

// Returns json.length() when committed, 0 when nothing changed.
template <class Fs, class Prefs>
size_t writeSlotProject(Fs* fs, Prefs& prefs, uint8_t slot, const char* blobKey,
                        const char* stringKey, const String& json) {
  switch (configStoreMode(fs, prefs)) {
    case ConfigStoreMode::File: {
      const size_t written = writeConfigSlotFile(*fs, slot, json);
      if (written != json.length()) return 0;
      // The file is committed and wins from here on. The marker and the NVS
      // removal are best effort: a missing marker only loses the "unavailable"
      // protection until the next save, and a leftover NVS copy is shadowed.
      if (!prefs.isKey(CONFIG_FILE_MARKER_KEY)) prefs.putUChar(CONFIG_FILE_MARKER_KEY, 1);
      removeProject(prefs, blobKey, stringKey);
      return written;
    }
    case ConfigStoreMode::Nvs:
      return writeProject(prefs, blobKey, stringKey, json);
    case ConfigStoreMode::Unavailable:
    default:
      return 0;
  }
}

// NVS first, then the file: a power cut in between leaves the file, which is
// the current project, rather than exposing an older NVS copy.
template <class Fs, class Prefs>
bool removeSlotProject(Fs* fs, Prefs& prefs, uint8_t slot, const char* blobKey,
                       const char* stringKey) {
  const ConfigStoreMode mode = configStoreMode(fs, prefs);
  if (mode == ConfigStoreMode::Unavailable) return false;
  bool ok = removeProject(prefs, blobKey, stringKey);
  if (mode == ConfigStoreMode::File && !removeConfigSlotFile(*fs, slot)) ok = false;
  return ok;
}

// Every slot file and temp copy, for clear-project and factory reset. Unlike
// removeSlotProject this leaves NVS alone; the callers erase their own keys.
template <class Fs>
bool removeAllConfigSlotFiles(Fs& fs) {
  bool ok = removeConfigSlotFile(fs, 0);
  if (!removeConfigSlotFile(fs, 1)) ok = false;
  return ok;
}

}  // namespace lightweaver
