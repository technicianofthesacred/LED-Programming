#pragma once

#include <Arduino.h>
#include <FS.h>

class WebServer;

// The quota is counted against the WHOLE filesystem's used bytes, so it also
// covers the playable project's slot files (/lw-config, see
// LightweaverConfigFileStore.h): 256 KiB is reserved for them on top of the
// original 3 MiB (live 64 KiB + staged candidate 64 KiB + temp copy 64 KiB,
// plus block rounding and directory metadata).
static constexpr size_t LW_PROJECT_CONFIG_FILE_RESERVE_BYTES = 256u * 1024u;
static constexpr size_t LW_PROJECT_REPOSITORY_QUOTA_BYTES = 3u * 1024u * 1024u + 256u * 1024u;
static constexpr size_t LW_PROJECT_RECOVERY_HEADROOM_BYTES = 64u * 1024u;
static constexpr size_t LW_PROJECT_MAX_BYTES = 768u * 1024u;
static constexpr size_t LW_PROJECT_MAX_CHUNK_BYTES = 2048;
static constexpr size_t LW_PROJECT_HTTP_MAX_BODY_BYTES = 4096;

struct LightweaverProjectHead {
  String projectId;
  String current;
  String currentBlob;
  String knownGood;
  String knownGoodBlob;
  uint32_t generation = 0;
};

class LightweaverProjectRepository {
 public:
  bool begin(String& message, bool readOnlyProbation = false);
  bool available() const { return available_; }
  // The exact message the last begin() call set, success or failure —
  // surfaced on /api/status and /api/firmware-info so an owner (or Studio)
  // can see WHY the repository is unavailable, not just that it is.
  const String& lastMessage() const { return lastMessage_; }
  String currentHead() const { return head_.current; }
  String currentProjectId() const { return head_.projectId; }
  bool stagingActive() const { return stagedProjectId_.length() > 0; }
  const LightweaverProjectHead& head() const { return head_; }
  size_t quotaBytes() const { return LW_PROJECT_REPOSITORY_QUOTA_BYTES; }
  size_t usedBytes() const;
  bool preflight(const String& projectId, size_t totalBytes,
                 const String& expectedHead, String& message) const;
  bool beginStaging(const String& projectId, size_t totalBytes,
                    size_t chunkSize, const String& contentHash,
                    const String& transferHash,
                    const String& expectedHead, String& message);
  bool appendChunk(uint32_t chunkIndex, const uint8_t* bytes, size_t size,
                   String& message);
  bool commit(const String& expectedHead, String& promotedHead,
              String& message);
  bool remove(const String& projectId, const String& expectedHead,
              String& message);
  File openCurrent(String& message) const;
  void cleanupAbandonedStaging();

 private:
  bool loadHead(String& message);
  bool writeHeadAtomically(const LightweaverProjectHead& head, String& message);
  bool hashFile(const String& path, String& hash, size_t& bytes,
                String& message) const;
  String immutablePath(const String& hash) const;
  bool validProjectId(const String& value) const;
  bool validHash(const String& value) const;

  bool available_ = false;
  String lastMessage_;
  LightweaverProjectHead head_;
  String stagedProjectId_;
  String stagedProjectHead_;
  String stagedTransferHash_;
  String stagedExpectedHead_;
  size_t stagedTotalBytes_ = 0;
  size_t stagedChunkSize_ = 0;
  size_t stagedBytes_ = 0;
  uint32_t nextChunkIndex_ = 0;
};

LightweaverProjectRepository& lightweaverProjectRepository();

// The playable project's slot files reach the filesystem only through these
// two calls (LightweaverStorage.cpp never names the filesystem itself). The
// first call mounts WITHOUT formatting; formatting stays in begin() above,
// with its probation rule. Returns nullptr while the filesystem is not
// mounted, and tries again once begin() has mounted (or formatted) it, so a
// card whose partition is formatted at first boot uses files without a reboot.
fs::FS* lightweaverConfigFilesystem();
// Total and used bytes of that filesystem; both 0 while it is not mounted.
void lightweaverConfigFilesystemUsage(size_t& totalBytes, size_t& usedBytes);
void registerLightweaverProjectRepository(WebServer& server);
