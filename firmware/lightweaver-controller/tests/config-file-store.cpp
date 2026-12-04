// Host harness for LightweaverConfigFileStore.h.
//
// Runs the SHIPPED slot read/write/remove code against a model filesystem and
// a model NVS, both of which can lose power at any mutation. The model
// filesystem is harsher than LittleFS: a file opened for writing exists (empty)
// at once and every write lands immediately, so a power cut mid-write leaves a
// torn temp file. The only atomic step is rename, as on the card.

#include <cassert>
#include <cstdio>
#include <cstring>
#include <map>
#include <set>
#include <string>

#include "Arduino.h"
#include "LightweaverConfigFileStore.h"

namespace {

struct PowerLoss {};

// Counts mutations across the filesystem and NVS together. Step failAt throws.
struct Power {
  int step = 0;
  int failAt = 0;  // 0 = never
  void tick() {
    ++step;
    if (failAt && step == failAt) throw PowerLoss{};
  }
  bool failingNow() const { return failAt && step + 1 == failAt; }
};

Power power;

class ModelFs;

class ModelFile {
 public:
  ModelFile() = default;
  ModelFile(ModelFs* fs, std::string path, bool writing) : fs_(fs), path_(std::move(path)), writing_(writing) {}
  explicit operator bool() const { return fs_ != nullptr; }
  size_t size() const;
  size_t read(uint8_t* buffer, size_t length);
  size_t write(const uint8_t* buffer, size_t length);
  void close() { fs_ = nullptr; }

 private:
  ModelFs* fs_ = nullptr;
  std::string path_;
  bool writing_ = false;
  size_t offset_ = 0;
};

class ModelFs {
 public:
  std::map<std::string, std::string> files;
  std::set<std::string> dirs;
  bool corruptNextWrite = false;
  bool refuseRename = false;

  bool exists(const char* path) const { return files.count(path) || dirs.count(path); }
  bool mkdir(const char* path) {
    power.tick();
    dirs.insert(path);
    return true;
  }
  bool remove(const char* path) {
    if (!files.count(path)) return false;
    power.tick();
    files.erase(path);
    return true;
  }
  bool rename(const char* from, const char* to) {
    if (!files.count(from) || refuseRename) return false;
    power.tick();
    files[to] = files[from];
    files.erase(from);
    return true;
  }
  ModelFile open(const char* path, const char* mode) {
    const std::string name(path);
    if (mode[0] == 'w') {
      const std::string dir = name.substr(0, name.rfind('/'));
      if (!dir.empty() && !dirs.count(dir)) return ModelFile();
      power.tick();
      files[name] = "";
      return ModelFile(this, name, true);
    }
    if (!files.count(name)) return ModelFile();
    return ModelFile(this, name, false);
  }
};

size_t ModelFile::size() const { return fs_->files[path_].size(); }

size_t ModelFile::read(uint8_t* buffer, size_t length) {
  const std::string& data = fs_->files[path_];
  const size_t left = data.size() - offset_;
  const size_t n = length < left ? length : left;
  memcpy(buffer, data.data() + offset_, n);
  offset_ += n;
  return n;
}

size_t ModelFile::write(const uint8_t* buffer, size_t length) {
  assert(writing_);
  std::string chunk(reinterpret_cast<const char*>(buffer), length);
  if (fs_->corruptNextWrite && length) {
    chunk[length / 2] ^= 0x20;
    fs_->corruptNextWrite = false;
  }
  if (power.failingNow()) {
    fs_->files[path_] += chunk.substr(0, length / 2);  // torn write
    power.tick();
  }
  power.tick();
  fs_->files[path_] += chunk;
  return length;
}

// NVS: what the slot code needs. Each put or remove is one mutation.
class ModelPrefs {
 public:
  std::map<std::string, std::string> strings;
  std::map<std::string, std::string> blobs;
  std::map<std::string, uint8_t> bytes;

  bool isKey(const char* key) const {
    return strings.count(key) || blobs.count(key) || bytes.count(key);
  }
  String getString(const char* key, const char* fallback) {
    return strings.count(key) ? String(strings[key]) : String(fallback);
  }
  size_t getBytesLength(const char* key) { return blobs.count(key) ? blobs[key].size() : 0; }
  size_t getBytes(const char* key, void* buffer, size_t maxLength) {
    if (!blobs.count(key)) return 0;
    const std::string& value = blobs[key];
    const size_t n = value.size() < maxLength ? value.size() : maxLength;
    memcpy(buffer, value.data(), n);
    return n;
  }
  size_t putBytes(const char* key, const void* value, size_t length) {
    power.tick();
    blobs[key] = std::string(static_cast<const char*>(value), length);
    return length;
  }
  size_t putUChar(const char* key, uint8_t value) {
    power.tick();
    bytes[key] = value;
    return 1;
  }
  bool remove(const char* key) {
    if (!isKey(key)) return false;
    power.tick();
    strings.erase(key);
    blobs.erase(key);
    bytes.erase(key);
    return true;
  }
};

constexpr const char* BLOB0 = "kgConfigBlob";
constexpr const char* STR0 = "knownGoodConfig";
constexpr const char* BLOB1 = "cdConfigBlob";
constexpr const char* STR1 = "candidateConfig";

std::string project(size_t bytes, char fill) {
  std::string value = "{\"pad\":\"";
  while (value.size() + 2 < bytes) value += fill;
  value += "\"}";
  return value;
}

bool same(const String& value, const std::string& expected) {
  return std::string(value.c_str()) == expected;
}

String read0(ModelFs* fs, ModelPrefs& prefs) {
  return lightweaver::readSlotProject(fs, prefs, 0, BLOB0, STR0);
}

size_t write0(ModelFs* fs, ModelPrefs& prefs, const std::string& json) {
  return lightweaver::writeSlotProject(fs, prefs, 0, BLOB0, STR0, String(json));
}

void fileWinsOverNvs() {
  ModelFs fs;
  ModelPrefs prefs;
  prefs.blobs[BLOB0] = project(300, 'n');
  fs.dirs.insert("/lw-config");
  fs.files["/lw-config/slot0.json"] = project(300, 'f');
  assert(same(read0(&fs, prefs), project(300, 'f')));
  assert(lightweaver::slotProjectInFile(&fs, prefs, 0));
  // Slot 1 has no file, so its NVS copy is read as before.
  prefs.blobs[BLOB1] = project(200, 'c');
  assert(same(lightweaver::readSlotProject(&fs, prefs, 1, BLOB1, STR1), project(200, 'c')));
  assert(!lightweaver::slotProjectInFile(&fs, prefs, 1));
}

void nvsProjectStillPlaysAfterUpdate() {
  // A card updated over Wi-Fi: file store mounted, nothing in it yet.
  ModelFs fs;
  ModelPrefs prefs;
  prefs.strings[STR0] = project(3500, 's');
  assert(same(read0(&fs, prefs), project(3500, 's')));
  assert(lightweaver::slotProjectStored(&fs, prefs, 0, BLOB0, STR0));
  assert(lightweaver::configStoreMode(&fs, prefs) == lightweaver::ConfigStoreMode::File);
}

void firstSaveMigrates() {
  ModelFs fs;
  ModelPrefs prefs;
  prefs.strings[STR0] = project(3000, 's');
  prefs.blobs[BLOB0] = project(3100, 'b');
  const std::string next = project(9000, 'n');
  assert(write0(&fs, prefs, next) == next.size());
  assert(fs.files["/lw-config/slot0.json"] == next);
  assert(!fs.files.count("/lw-config/slot0.tmp"));
  assert(!prefs.isKey(BLOB0) && !prefs.isKey(STR0));
  assert(prefs.isKey(lightweaver::CONFIG_FILE_MARKER_KEY));
  assert(same(read0(&fs, prefs), next));
}

// Power lost at every mutation of a save leaves exactly the old or the new
// project, whole, and the new one once the rename has happened.
void powerCutAtEveryStep(bool startInFile) {
  const std::string before = project(5000, 'o');
  const std::string after = project(7000, 'w');
  bool sawOld = false;
  bool sawNew = false;
  for (int failAt = 1;; ++failAt) {
    ModelFs fs;
    ModelPrefs prefs;
    if (startInFile) {
      fs.dirs.insert("/lw-config");
      fs.files["/lw-config/slot0.json"] = before;
      prefs.bytes[lightweaver::CONFIG_FILE_MARKER_KEY] = 1;
    } else {
      prefs.blobs[BLOB0] = before;
    }
    power = Power{};
    power.failAt = failAt;
    bool lost = false;
    try {
      write0(&fs, prefs, after);
    } catch (const PowerLoss&) {
      lost = true;
    }
    power = Power{};
    const String now = read0(&fs, prefs);
    const bool isOld = same(now, before);
    const bool isNew = same(now, after);
    assert(isOld || isNew);
    sawOld = sawOld || isOld;
    sawNew = sawNew || isNew;
    // Once the slot file holds the new project it must keep it.
    if (fs.files.count("/lw-config/slot0.json") && fs.files["/lw-config/slot0.json"] == after) assert(isNew);
    // The next save after any cut still succeeds and wins.
    const std::string third = project(6000, 't');
    assert(write0(&fs, prefs, third) == third.size());
    assert(same(read0(&fs, prefs), third));
    assert(!fs.files.count("/lw-config/slot0.tmp"));
    if (!lost) break;
  }
  assert(sawOld && sawNew);
}

void verifyFailureKeepsOld() {
  ModelFs fs;
  ModelPrefs prefs;
  const std::string before = project(4000, 'o');
  prefs.blobs[BLOB0] = before;
  fs.corruptNextWrite = true;
  assert(write0(&fs, prefs, project(8000, 'n')) == 0);
  assert(same(read0(&fs, prefs), before));
  assert(prefs.isKey(BLOB0));
  assert(!fs.files.count("/lw-config/slot0.tmp"));
  assert(!fs.files.count("/lw-config/slot0.json"));
  // A refused rename also leaves the previous file in place.
  const std::string inFile = project(4500, 'f');
  assert(write0(&fs, prefs, inFile) == inFile.size());
  fs.refuseRename = true;
  assert(write0(&fs, prefs, project(4600, 'x')) == 0);
  assert(same(read0(&fs, prefs), inFile));
  assert(!fs.files.count("/lw-config/slot0.tmp"));
}

void staleTempIsReplaced() {
  ModelFs fs;
  ModelPrefs prefs;
  fs.dirs.insert("/lw-config");
  fs.files["/lw-config/slot0.tmp"] = "{\"torn";
  const std::string next = project(2000, 'n');
  assert(write0(&fs, prefs, next) == next.size());
  assert(same(read0(&fs, prefs), next));
  assert(!fs.files.count("/lw-config/slot0.tmp"));
}

void removeClearsEverything() {
  ModelFs fs;
  ModelPrefs prefs;
  assert(write0(&fs, prefs, project(3000, 'a')) > 0);
  prefs.blobs[BLOB0] = project(100, 'b');  // a leftover from a cut before removal
  fs.files["/lw-config/slot0.tmp"] = "x";
  assert(lightweaver::removeSlotProject(&fs, prefs, 0, BLOB0, STR0));
  assert(!lightweaver::slotProjectStored(&fs, prefs, 0, BLOB0, STR0));
  assert(fs.files.empty());
  assert(!prefs.isKey(BLOB0) && !prefs.isKey(STR0));
  assert(same(read0(&fs, prefs), ""));

  // Power lost during a removal: the project is either gone or still whole.
  for (int failAt = 1;; ++failAt) {
    ModelFs cutFs;
    ModelPrefs cutPrefs;
    const std::string kept = project(3000, 'k');
    assert(write0(&cutFs, cutPrefs, kept) > 0);
    cutPrefs.blobs[BLOB0] = project(2000, 'z');  // older copy a cut left behind
    power = Power{};
    power.failAt = failAt;
    bool lost = false;
    try {
      lightweaver::removeSlotProject(&cutFs, cutPrefs, 0, BLOB0, STR0);
    } catch (const PowerLoss&) {
      lost = true;
    }
    power = Power{};
    const String now = read0(&cutFs, cutPrefs);
    assert(same(now, kept) || same(now, ""));
    if (!lost) break;
  }

  ModelFs both;
  ModelPrefs bothPrefs;
  assert(lightweaver::writeSlotProject(&both, bothPrefs, 0, BLOB0, STR0, String(project(100, 'a'))) > 0);
  assert(lightweaver::writeSlotProject(&both, bothPrefs, 1, BLOB1, STR1, String(project(100, 'b'))) > 0);
  assert(lightweaver::removeAllConfigSlotFiles(both));
  assert(both.files.empty());
}

void fallsBackToNvsWhenNotMounted() {
  ModelPrefs prefs;
  ModelFs* none = nullptr;
  assert(lightweaver::configStoreMode(none, prefs) == lightweaver::ConfigStoreMode::Nvs);
  const std::string json = project(3000, 'n');
  assert(write0(none, prefs, json) == json.size());
  assert(prefs.blobs[BLOB0] == json);
  assert(!prefs.isKey(lightweaver::CONFIG_FILE_MARKER_KEY));
  assert(same(read0(none, prefs), json));
  assert(lightweaver::slotProjectStored(none, prefs, 0, BLOB0, STR0));
  assert(lightweaver::removeSlotProject(none, prefs, 0, BLOB0, STR0));
  assert(!lightweaver::slotProjectStored(none, prefs, 0, BLOB0, STR0));
}

void unavailableNeverLooksBlank() {
  // The project was saved as a file, then the filesystem could not be mounted.
  ModelPrefs prefs;
  ModelFs* none = nullptr;
  prefs.bytes[lightweaver::CONFIG_FILE_MARKER_KEY] = 1;
  prefs.blobs[BLOB0] = project(500, 'o');  // an older copy that must not play
  assert(lightweaver::configStoreMode(none, prefs) == lightweaver::ConfigStoreMode::Unavailable);
  assert(same(read0(none, prefs), ""));
  assert(lightweaver::slotProjectStored(none, prefs, 0, BLOB0, STR0));
  assert(write0(none, prefs, project(600, 'n')) == 0);
  assert(prefs.blobs[BLOB0] == project(500, 'o'));
  assert(!lightweaver::removeSlotProject(none, prefs, 0, BLOB0, STR0));
  assert(std::string(lightweaver::configStoreModeName(lightweaver::ConfigStoreMode::Unavailable)) == "unavailable");
  assert(std::string(lightweaver::configStoreModeName(lightweaver::ConfigStoreMode::File)) == "file");
  assert(std::string(lightweaver::configStoreModeName(lightweaver::ConfigStoreMode::Nvs)) == "nvs");
}

void largeProjectRoundTrips() {
  ModelFs fs;
  ModelPrefs prefs;
  const std::string big = project(60000, 'L');
  assert(big.size() == 60000);
  assert(write0(&fs, prefs, big) == big.size());
  assert(same(read0(&fs, prefs), big));
  const std::string full = project(65536, 'F');
  assert(lightweaver::writeSlotProject(&fs, prefs, 1, BLOB1, STR1, String(full)) == full.size());
  assert(same(lightweaver::readSlotProject(&fs, prefs, 1, BLOB1, STR1), full));
  assert(same(read0(&fs, prefs), big));
  assert(lightweaver::slotProjectNonEmpty(&fs, prefs, 0, BLOB0, STR0));
  ModelFs empty;
  ModelPrefs emptyPrefs;
  assert(!lightweaver::slotProjectNonEmpty(&empty, emptyPrefs, 0, BLOB0, STR0));
  emptyPrefs.blobs[BLOB0] = project(100, 'n');
  assert(lightweaver::slotProjectNonEmpty(&empty, emptyPrefs, 0, BLOB0, STR0));
}

void roomArithmetic() {
  constexpr size_t partition = 0x360000;
  constexpr size_t cap = 65536;
  // An empty filesystem: the contract capacity.
  assert(lightweaver::configFileRoomBytes(partition, 0, cap) == cap);
  // Full, or nothing beyond the margin: no room.
  assert(lightweaver::configFileRoomBytes(partition, partition, cap) == 0);
  assert(lightweaver::configFileRoomBytes(partition, partition + 1, cap) == 0);
  assert(lightweaver::configFileRoomBytes(partition, partition - lightweaver::CONFIG_FILE_MARGIN_BYTES, cap) == 0);
  // In between, the promise is whole blocks at 4,064 bytes each, and the
  // promised file plus the margin always fits what is free.
  for (size_t free = 0; free < 200000; free += 777) {
    const size_t room = lightweaver::configFileRoomBytes(partition, partition - free, cap);
    assert(room <= cap);
    const size_t blocks = (room + lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES - 1) /
                          lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES;
    assert(blocks * lightweaver::CONFIG_FILE_BLOCK_BYTES + lightweaver::CONFIG_FILE_MARGIN_BYTES <= free ||
           room == 0);
  }
  assert(lightweaver::configFileRoomBytes(partition, partition - (lightweaver::CONFIG_FILE_MARGIN_BYTES + 4096), cap) ==
         lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES);
  // The worst moment the 256 KiB reserve must cover: two full slot files and
  // a temp copy, block-rounded, plus the margin.
  const size_t fullFileBlocks = (cap + lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES - 1) /
                                lightweaver::CONFIG_FILE_BLOCK_USABLE_BYTES;
  assert(3 * fullFileBlocks * lightweaver::CONFIG_FILE_BLOCK_BYTES + lightweaver::CONFIG_FILE_MARGIN_BYTES <=
         256u * 1024u);
}

}  // namespace

int main() {
  fileWinsOverNvs();
  nvsProjectStillPlaysAfterUpdate();
  firstSaveMigrates();
  powerCutAtEveryStep(false);
  powerCutAtEveryStep(true);
  verifyFailureKeepsOld();
  staleTempIsReplaced();
  removeClearsEverything();
  fallsBackToNvsWhenNotMounted();
  unavailableNeverLooksBlank();
  largeProjectRoundTrips();
  roomArithmetic();
  std::puts("config-file-store: all cases passed");
  return 0;
}
