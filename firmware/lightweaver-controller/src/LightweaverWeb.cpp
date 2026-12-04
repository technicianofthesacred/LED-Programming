#include <ArduinoJson.h>

#include "LightweaverPsramJson.h"
#include "LightweaverWeb.h"
#include "LightweaverRuntimeApi.h"
#include "LightweaverWledJsonApi.h"
#include "LightweaverWledRealtime.h"
#include "LightweaverArtnet.h"
#include "LightweaverConnectivityPolicy.h"
#include "LightweaverControlTransaction.h"
#include "LightweaverRecipe.h"
#include "LightweaverColorJourney.h"
#include "LightweaverShapeMap.h"
#include "LightweaverSoundLevels.h"
#include "LightweaverConnectivityOrchestrator.h"
#include "LightweaverHardwareContract.h"
#include "LightweaverWifiChannelPolicy.h"
#include "LightweaverUsbWifiPolicy.h"
#include "LightweaverWifiCredentialPolicy.h"
#include "LightweaverOwnerCapability.h"
#include "LightweaverExactWritePolicy.h"
#include "LightweaverCardNamePolicy.h"
#include "LightweaverHttpFrameStream.h"
#include "LightweaverFirmwareUpdate.h"
#include "LightweaverFirmwareBootHealth.h"
#include "LightweaverProjectRepository.h"
#include "LightweaverCrashRecorder.h"
#include "LightweaverMedia.h"
#include "LightweaverCardStudio.h"
#include "LightweaverOutputColorParser.h"
#include "LightweaverHttpBoundedWrite.h"
#include "LightweaverNativeArmPolicy.h"
#include "LightweaverClientPolicy.h"
#include <WiFi.h>
#include <ESPmDNS.h>
#include <DNSServer.h>
#include <cerrno>
#include <atomic>
#include <climits>
#include <cstdlib>
#include <esp_heap_caps.h>
#include <esp_task_wdt.h>
#include <lwip/sockets.h>

#ifndef LW_HTTP_RAW_BODY_MAX_MS
#define LW_HTTP_RAW_BODY_MAX_MS 30000
#endif

// Called by the patched WebServer raw parser
// (scripts/guard-webserver-control-body.py) before every body read. A body
// read can wait five seconds for bytes that never come; feeding the task
// watchdog here keeps a stalled upload from restarting the card, and a body
// still unfinished after LW_HTTP_RAW_BODY_MAX_MS ends as an aborted request.
bool lightweaverRawBodyReadAllowed(size_t receivedBytes) {
  static uint32_t startedAtMs = 0;
  const uint32_t nowMs = millis();
  if (receivedBytes == 0) startedAtMs = nowMs;
  esp_task_wdt_reset();
  return nowMs - startedAtMs < LW_HTTP_RAW_BODY_MAX_MS;
}

namespace {
class ClientOriginGuard final : public RequestHandler {
 public:
  ClientOriginGuard(WebServer& web, RequestHandler* delegate): web_(web), delegate_(delegate) {}
  ~ClientOriginGuard() override { delete delegate_; }
  bool denied() const {
    const char* method = web_.method() == HTTP_GET ? "GET" : web_.method() == HTTP_POST ? "POST" : web_.method() == HTTP_OPTIONS ? "OPTIONS" : "OTHER";
    return web_.header("Origin") == "https://light.mandalacodes.com" &&
        !clientHttpRouteAllowed(method, web_.uri().c_str());
  }
  bool canHandle(HTTPMethod method, String uri) override { return delegate_->canHandle(method, uri); }
  bool canRaw(String uri) override { return denied() || delegate_->canRaw(uri); }
  bool canUpload(String uri) override { return !denied() && delegate_->canUpload(uri); }
  void reject() { web_.send(403, "application/json", "{\"ok\":false,\"error\":\"client operation unavailable\"}"); }
  bool handle(WebServer& web, HTTPMethod method, String uri) override {
    if (denied()) { reject(); return true; }
    return delegate_->handle(web, method, uri);
  }
  void raw(WebServer& web, String uri, HTTPRaw& body) override {
    if (denied()) { if (body.status == RAW_START) { reject(); web.client().stop(); } return; }
    delegate_->raw(web, uri, body);
  }
  void upload(WebServer& web, String uri, HTTPUpload& body) override {
    if (!denied()) delegate_->upload(web, uri, body);
  }
 private:
  WebServer& web_;
  RequestHandler* delegate_;
};
class ClientGuardedWebServer final : public WebServer {
 public:
  ClientGuardedWebServer(): WebServer(80) {}
  void protectRegisteredHandlers() {
    RequestHandler* current = _firstHandler;
    _firstHandler = nullptr; _lastHandler = nullptr;
    while (current) {
      RequestHandler* next = current->next();
      current->next(nullptr);
      addHandler(new ClientOriginGuard(*this, current));
      current = next;
    }
  }
  // WebServer serves one client at a time. A browser can open a connection
  // and send nothing on it (a preconnect, or a socket left by a tab that
  // reloaded), and WebServer then waits HTTP_MAX_DATA_WAIT (5 s) for it while
  // every other request queues. After a restart, reconnecting tabs stacked
  // these waits into 2 to 14 s answers for the first ~45 s (measured on the
  // bench card, 2026-12-02). Let such a silent client go sooner; a real
  // request's first bytes arrive well inside the limit.
  void releaseSilentClient(uint32_t silentMs) {
    if (_currentStatus != HC_WAIT_READ || !_currentClient.connected()) return;
    if (_currentClient.available()) return;
    if (millis() - _statusChange <= silentMs) return;
    _currentClient.stop();
    _currentClient = decltype(_currentClient)();
    _currentStatus = HC_NONE;
  }

  // Status line and headers for a body of exactly `length` bytes that the
  // caller then writes with sendContent (see sendJsonDocument).
  void sendHeadersForBody(int code, const char* contentType, size_t length) {
    String header;
    _contentLength = length;
    _prepareHeader(header, code, contentType, length);
    _currentClientWrite(header.c_str(), header.length());
  }

 protected:
  // Every reply byte goes through here (WebServer::send, sendContent, send_P).
  // See LightweaverHttpBoundedWrite.h: the framework's write could block the
  // loop task past the task watchdog on a project-sized reply.
  size_t _currentClientWrite(const char* b, size_t l) override {
    return boundedWrite(reinterpret_cast<const uint8_t*>(b), l);
  }
  size_t _currentClientWrite_P(PGM_P b, size_t l) override {
    // Flash is memory-mapped on the ESP32-S3, so a PGM pointer reads directly.
    return boundedWrite(reinterpret_cast<const uint8_t*>(b), l);
  }

 private:
  struct LwipSocket {
    int fd;
    int send(const uint8_t* data, size_t len) {
      const int taken = lwip_send(fd, data, len, MSG_DONTWAIT);
      if (taken > 0) return taken;
      if (taken == 0) return 0;
      return (errno == EAGAIN || errno == EWOULDBLOCK || errno == ENOMEM) ? 0 : -1;
    }
    void waitWritable(uint32_t ms) {
      fd_set set;
      FD_ZERO(&set);
      FD_SET(fd, &set);
      struct timeval tv;
      tv.tv_sec = 0;
      tv.tv_usec = static_cast<long>(ms) * 1000L;
      lwip_select(fd + 1, nullptr, &set, nullptr, &tv);
    }
    uint32_t nowMs() { return millis(); }
    void feed() { esp_task_wdt_reset(); }
  };

  size_t boundedWrite(const uint8_t* data, size_t len) {
    if (!len) return 0;
    const int fd = _currentClient.fd();
    if (!_currentClient.connected() || fd < 0) return 0;
    LwipSocket socket{fd};
    const LwBoundedWriteResult result = lwBoundedWrite(socket, data, len);
#ifdef LW_HTTP_WRITE_TRACE
    if (len > 4096 || result.end != LwBoundedWriteEnd::Complete || result.longestWaitMs > 200) {
      Serial.printf("[http-write] len=%u sent=%u end=%u ms=%u longestWait=%u wouldBlock=%u heapInt=%u largestInt=%u\n",
                    static_cast<unsigned>(len), static_cast<unsigned>(result.sent),
                    static_cast<unsigned>(result.end), static_cast<unsigned>(result.elapsedMs),
                    static_cast<unsigned>(result.longestWaitMs), static_cast<unsigned>(result.wouldBlock),
                    static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
                    static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)));
    }
#endif
    if (result.end != LwBoundedWriteEnd::Complete) _currentClient.stop();
    return result.sent;
  }
};
// How long a connected client may stay silent before the next client is served.
constexpr uint32_t LW_HTTP_SILENT_CLIENT_MS = 750;
ClientGuardedWebServer server;
DNSServer dnsServer;
bool dnsServerActive = false;
RuntimeConfig* runtimeConfigPtr = nullptr;
ErrorCode* errorCodePtr = nullptr;
uint16_t* totalPixelsPtr = nullptr;
uint8_t* currentLookIndexPtr = nullptr;
#ifndef LW_WEB_WIFI_MAX_BODY_BYTES
#error "LW_WEB_WIFI_MAX_BODY_BYTES must be configured with the WebServer parser guard"
#endif
#ifndef LW_WEB_WIFI_ACK_MAX_BODY_BYTES
#error "LW_WEB_WIFI_ACK_MAX_BODY_BYTES must be configured with the WebServer parser guard"
#endif
#ifndef LW_WEB_CONFIG_MAX_BODY_BYTES
#error "LW_WEB_CONFIG_MAX_BODY_BYTES must be configured with the WebServer parser guard"
#endif
#ifndef LW_WEB_CANDIDATE_MAX_BODY_BYTES
#error "LW_WEB_CANDIDATE_MAX_BODY_BYTES must be configured with the WebServer parser guard"
#endif

constexpr size_t LW_MAX_CONTROL_BODY_BYTES = 4096;
uint8_t controlRequestBody[LW_MAX_CONTROL_BODY_BYTES + 1] = {};
size_t controlRequestBodyLength = 0;
bool controlRequestBodyReady = false;
bool controlRequestBodyRejected = false;
// POST /api/sound/levels: {"l":[bass,mid,hi]}, rejected from the headers above
// 64 bytes, before any body is read.
constexpr size_t LW_MAX_SOUND_LEVELS_BODY_BYTES = lightweaver::kSoundLevelsHttpMaxBodyBytes;
uint8_t soundLevelsRequestBody[LW_MAX_SOUND_LEVELS_BODY_BYTES + 1] = {};
size_t soundLevelsRequestBodyLength = 0;
bool soundLevelsRequestBodyReady = false;
bool soundLevelsRequestBodyRejected = false;
// /api/config and /api/wiring/candidate carry a whole project, up to the
// config file store's 65,536 bytes (firmware 1.4.0; the NVS limit before was
// 3,968). The storage layer then refuses anything over the room the card has
// right now, with "config too large for card storage (N bytes, max M)".
constexpr size_t LW_MAX_RUNTIME_REQUEST_BODY_BYTES = 65536;
constexpr size_t LW_CANDIDATE_ENVELOPE_BYTES = 14;
constexpr size_t LW_MAX_CANDIDATE_REQUEST_BODY_BYTES =
  LW_MAX_RUNTIME_REQUEST_BODY_BYTES + LW_CANDIDATE_ENVELOPE_BYTES;
static_assert(LW_MAX_RUNTIME_REQUEST_BODY_BYTES == LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES,
              "runtime request capacity must match the generated hardware contract");
static_assert(LW_WEB_CONFIG_MAX_BODY_BYTES == LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES,
              "parser request capacity must match the generated hardware contract");
static_assert(LW_WEB_CANDIDATE_MAX_BODY_BYTES ==
                  LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES + LW_CANDIDATE_ENVELOPE_BYTES,
              "candidate parser capacity must match the generated hardware contract");
// The body is held in a buffer sized from Content-Length at RAW_START, in
// PSRAM when there is some, so a 64 KiB project costs no internal RAM and an
// idle card holds no body at all. Exactly one buffer exists at a time: it is
// freed when the handler has consumed it, when the request is rejected or
// aborted, and before the next request allocates its own.
uint8_t* runtimeRequestBody = nullptr;
size_t runtimeRequestBodyLength = 0;
size_t runtimeRequestExpectedLength = 0;
size_t runtimeRequestBodyLimit = 0;
bool runtimeRequestBodyReady = false;
bool runtimeRequestBodyRejected = false;

void releaseRuntimeRequestBody() {
  if (runtimeRequestBody) free(runtimeRequestBody);
  runtimeRequestBody = nullptr;
  runtimeRequestBodyLength = 0;
  runtimeRequestBodyReady = false;
}

bool allocateRuntimeRequestBody(size_t bytes) {
  releaseRuntimeRequestBody();
  void* buffer = heap_caps_malloc(bytes + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!buffer) buffer = malloc(bytes + 1);
  runtimeRequestBody = static_cast<uint8_t*>(buffer);
  return runtimeRequestBody != nullptr;
}

// Frees the body on every return path of a handler that consumes it.
struct RuntimeRequestBodyRelease {
  ~RuntimeRequestBodyRelease() { releaseRuntimeRequestBody(); }
};
constexpr size_t LW_MAX_WIFI_REQUEST_BODY_BYTES = LW_WEB_WIFI_MAX_BODY_BYTES;
constexpr size_t LW_MAX_WIFI_ACK_REQUEST_BODY_BYTES = LW_WEB_WIFI_ACK_MAX_BODY_BYTES;
static_assert(LW_MAX_WIFI_REQUEST_BODY_BYTES >= 320,
              "WiFi request body limit must cover escaped credentials");
static_assert(LW_MAX_WIFI_ACK_REQUEST_BODY_BYTES >= 128,
              "WiFi acknowledgement body limit is too small");
uint8_t wifiRequestBody[LW_MAX_WIFI_REQUEST_BODY_BYTES + 1] = {};
size_t wifiRequestBodyLength = 0;
size_t wifiRequestExpectedLength = 0;
size_t wifiRequestBodyLimit = 0;
bool wifiRequestBodyReady = false;
bool wifiRequestBodyRejected = false;
constexpr uint32_t LW_HANDOFF_RESPONSE_SETTLE_MS = 400;
bool apTeardownScheduled = false;
bool apRadioStarted = false;
// Channel the setup AP is currently broadcasting on (0 = SDK default).
uint8_t apChannel = 0;
// Rate limit for restarting a station scan that failed or has no results.
// Slow enough not to thrash the shared radio, fast enough that the setup
// page fills in within a poll or two once the radio is free.
constexpr uint32_t LW_WIFI_SCAN_RETRY_MS = 3000;
// How many networks the setup picker is given. The list is deduplicated by name
// and sorted strongest-first before this bound is applied, so the bound cuts off
// distant networks rather than whichever ones the radio happened to find last.
constexpr int LW_WIFI_SCAN_MAX_NETWORKS = 20;
uint32_t lastScanStartMs = 0;
uint32_t apTeardownGeneration = 0;
uint32_t apTeardownDeadlineMs = 0;
String apTeardownStationIp;
lightweaver::UsbWifiLineBuffer<1536> usbWifiLine;
uint32_t usbWifiLastByteMs = 0;
String usbWifiAttemptId;
uint32_t usbWifiAttemptGeneration = 0;
std::atomic<uint16_t> usbWifiDisconnectReason{0};
std::atomic<bool> usbWifiObserveDisconnects{false};
std::atomic<bool> usbWifiStationStopped{true};
std::atomic<uint16_t> wifiJoinDisconnectReason{0};
std::atomic<bool> wifiJoinSawAssociation{false};
std::atomic<bool> wifiJoinObserveEvents{false};
bool webJoinRequiresFence = false;
bool webJoinWaitsForPriorStop = false;
bool wifiJoinFencePending = false;
uint32_t wifiJoinFenceStartMs = 0;
bool usbWifiJoinFailed = false;
uint32_t usbWifiJoinStartAt = 0;
// A USB Wi-Fi change on a card that already had a proven network keeps that
// network in NVS until the new one associates. Kept = the slot exists for the
// current USB attempt; RollbackPending = the new network failed to join and the
// main loop must put the kept one back (never done inside the connectivity
// orchestrator callback, whose returned state would overwrite the rejoin);
// Restored = the card is back on its previous network, reported to Studio.
bool usbWifiFallbackKept = false;
bool usbWifiRollbackPending = false;
bool usbWifiPreviousRestored = false;
// The WiFi event task only writes the bounded reason. It never touches the
// runtime config, response JSON, USB stream, or a credential string.


void startApMode(RuntimeConfig& config);
void ensureRecoveryAp(RuntimeConfig& config);
void beginStationJoin(RuntimeConfig& config, uint32_t generation);
void scheduleApTeardown(uint32_t generation);

// Bridge protocol version — the card-page postMessage bridge contract shared
// with Studio (lightweaver/src/lib/cardBridge.js). Bump when the bridge script
// gains message types Studio must feature-detect. v1 added the 'frame' relay
// (live pixel streaming) and version reporting itself. v2 adds the correlated,
// station-origin-only 'wifi-handoff-ack' relay. v3 forwards a per-segment
// `start` offset on 'frame', which is what lets Studio chunk a frame past the
// card's 4096-byte WebSocket payload cap (~450 pixels) instead of having the
// card silently drop the whole frame; pre-v1 firmware sends no version at all
// and Studio treats it as 0 (legacy). The bridge script strings below splice
// String(LW_BRIDGE_VERSION) in, so this constant is the single source of truth.
// v4 adds 'beacon-ports' / 'beacon-port': the blank-card port probe, which lets
// Studio ask ONE named port to light instead of making the owner wait for the
// sweep to reach it. Studio feature-detects, so a v3 card simply offers no grid.
// v5 adds the 'clear-project' relay — the non-destructive "clear temporary
// setup" for a card stranded on a bench-discovery project. v6 adds explicit
// release of the passive bridge utility; Setup completion itself keeps it live.
// v7 adds the 'open-studio' message: when the card page was launched by
// Studio and its opener is still alive, "Edit in Studio" / "Open Lightweaver
// Studio" posts { type:'open-studio', href, editLook, editPattern } to the
// opener (targetOrigin = the already-validated studioOrigin) and focuses it,
// instead of reloading the opener tab and discarding its in-memory state.
// Studio feature-detects, so a pre-v7 card simply keeps reloading the tab.
constexpr int LW_BRIDGE_VERSION = 9;

String apSsid() {
  uint64_t mac = ESP.getEfuseMac();
  char suffix[5];
  snprintf(suffix, sizeof(suffix), "%04X", uint16_t(mac & 0xffff));
  return String("Lightweaver-") + suffix;
}

String sanitizeHostname(const String& raw) {
  String out;
  for (size_t i = 0; i < raw.length(); i++) {
    char c = raw[i];
    if (c >= 'A' && c <= 'Z') c = c + 32;
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') out += c;
  }
  if (!out.length()) out = "lightweaver";
  if (out.length() > 32) out = out.substring(0, 32);
  return out;
}

// corsOriginAllowed is declared in LightweaverWeb.h and defined at the bottom
// of this file, OUTSIDE this anonymous namespace — the WLED-compat JSON API
// shares it, and a definition in here would shadow the global declaration and
// make every call ambiguous.
void sendCors() {
  lightweaverCrashNoteActivity(server.uri().c_str());
  String origin = server.header("Origin");
  const bool clientRoute = server.uri() == "/api/status" || server.uri() == "/api/patterns" ||
      server.uri() == "/api/zones" || server.uri() == "/api/control" ||
      server.uri() == "/api/client-playlist" || server.uri() == "/api/client-pattern" || server.uri() == "/api/firmware-info";
  if (corsOriginAllowed(origin) || (origin == "https://light.mandalacodes.com" && clientRoute)) {
    server.sendHeader("Access-Control-Allow-Origin", origin);
    server.sendHeader("Vary", "Origin");
    server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
    server.sendHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    server.sendHeader("Access-Control-Allow-Private-Network", "true");
  }
  server.sendHeader("Cache-Control", "no-store, no-cache, must-revalidate");
}

void handleOptions() {
  sendCors();
  server.send(204, "text/plain", "");
}

bool hasControlField(JsonDocument& doc, const char* key) {
  return !doc[key].isNull() || server.hasArg(key);
}

String controlString(JsonDocument& doc, const char* key) {
  if (!doc[key].isNull()) return String(doc[key].as<const char*>());
  return server.arg(key);
}

float controlFloat(JsonDocument& doc, const char* key) {
  if (!doc[key].isNull()) return doc[key].as<float>();
  return server.arg(key).toFloat();
}

int controlInt(JsonDocument& doc, const char* key) {
  if (!doc[key].isNull()) return doc[key].as<int>();
  return server.arg(key).toInt();
}

bool parseControlIntStrict(JsonDocument& doc, const char* key, int& value) {
  if (!doc[key].isNull()) {
    if (!doc[key].is<int>()) return false;
    value = doc[key].as<int>();
    return true;
  }
  if (!server.hasArg(key)) return false;
  const String raw = server.arg(key);
  if (!raw.length()) return false;
  for (size_t index = 0; index < raw.length(); index++) {
    if (raw[index] < '0' || raw[index] > '9') return false;
  }
  char* end = nullptr;
  errno = 0;
  const long parsed = strtol(raw.c_str(), &end, 10);
  if (errno == ERANGE || end == raw.c_str() || *end != '\0' ||
      parsed < INT_MIN || parsed > INT_MAX) return false;
  value = static_cast<int>(parsed);
  return true;
}

bool controlBool(JsonDocument& doc, const char* key) {
  if (!doc[key].isNull()) return doc[key].as<bool>();
  String value = server.arg(key);
  value.toLowerCase();
  return value == "1" || value == "true" || value == "yes" || value == "on";
}

String escapeHtml(const String& in) {
  String out;
  out.reserve(in.length());
  for (size_t i = 0; i < in.length(); i++) {
    char c = in[i];
    if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '&') out += "&amp;";
    else if (c == '"') out += "&quot;";
    else if (c == '\'') out += "&#39;";  // values are injected into single-quoted attributes
    else out += c;
  }
  return out;
}

String cardBridgeHost(const RuntimeConfig& cfg) {
  if (cfg.activeIp.length() > 0) return cfg.activeIp;
  if (cfg.activeHostname.length() > 0) return cfg.activeHostname + ".local";
  if (cfg.wifi.hostname.length() > 0) return cfg.wifi.hostname + ".local";
  return "lightweaver.local";
}

String studioBridgeUrl(const RuntimeConfig& cfg) {
  String url = "https://led.mandalacodes.com/?cardBridge=1&cardHost=";
  url += cardBridgeHost(cfg);
  url += "#screen=card&section=overview";
  return url;
}

String studioSetupUrl(const RuntimeConfig& cfg) {
  String url = "https://led.mandalacodes.com/?cardBridge=1&cardHost=";
  url += cardBridgeHost(cfg);
  url += "#screen=card&section=setup";
  return url;
}

String studioOpenScript() {
  String script;
  script.reserve(2600);
  const String bridgeVersion = String(LW_BRIDGE_VERSION);
  script += F("let lwBridgeUtilityActive=false;"
           "const lwLocalCardHost=value=>{"
             "let host=String(value||'').trim().toLowerCase();if(!host)return'';"
             "try{host=new URL('http://'+host).hostname.toLowerCase()}catch(_){return''}"
             "if(host==='localhost'||/^[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.local$/.test(host))return host;"
             "const p=host.split('.');if(p.length!==4||p.some(x=>!/^\\d{1,3}$/.test(x)||Number(x)>255))return'';"
             "const a=Number(p[0]),b=Number(p[1]);return a===10||a===127||(a===192&&b===168)||(a===172&&b>=16&&b<=31)||(a===169&&b===254)?host:''"
           "};"
           "const lwActivateBridgeUtility=()=>{"
             "const wrap=document.querySelector('.wrap'),utility=$('bridge-utility');"
             "if(!lwBridgeLaunch||!window.opener||window.opener.closed||!wrap||!utility)return false;"
             "lwBridgeUtilityActive=true;wrap.hidden=true;utility.hidden=false;document.body.classList.add('bridge-utility-mode');"
             "try{sessionStorage.setItem('lwBridgeUtility','1')}catch(_){}"
             "try{window.resizeTo(360,180)}catch(_){}"
             "return true"
           "};"
           "const lwShowVisibleCardPage=()=>{"
             "const wrap=document.querySelector('.wrap'),utility=$('bridge-utility');"
             "lwBridgeUtilityActive=false;if(wrap)wrap.hidden=false;if(utility)utility.hidden=true;document.body.classList.remove('bridge-utility-mode');"
             "try{sessionStorage.removeItem('lwBridgeUtility')}catch(_){}"
             "return false"
           "};"
           "const lwRestoreBridgeUtility=()=>lwBridgeUtilityIntent()?lwActivateBridgeUtility():lwShowVisibleCardPage();"
           "function lwOpenStudio(event,url){"
           "if(event)event.preventDefault();"
           "let editLook='',editPattern='';"
           "try{"
             "const requested=new URL(url,'https://led.mandalacodes.com/');"
             "const u=new URL('https://led.mandalacodes.com/');"
             "u.searchParams.set('cardBridge','1');"
             "const requestedHost=lwLocalCardHost(requested.searchParams.get('cardHost'));"
             "const pageHost=lwLocalCardHost(location.hostname||location.host);"
             "const cardHost=requestedHost||pageHost;if(cardHost)u.searchParams.set('cardHost',cardHost);"
             "let editing=false;for(const key of ['editPattern','editLook']){const value=requested.searchParams.get(key)||'';if(/^[a-z0-9_-]{1,64}$/i.test(value)){u.searchParams.set(key,value);editing=true;if(key==='editPattern')editPattern=value;else editLook=value}}"
             "u.hash=!editing&&requested.hash==='#screen=layout'?'#screen=layout':!editing&&requested.hash==='#screen=card&section=setup'?'#screen=card&section=setup':'#screen=card&section=overview';url=u.href"
           "}catch(_){url='https://led.mandalacodes.com/?cardBridge=1#screen=card&section=overview'}"
           "let opener=null;try{if(lwBridgeLaunch&&window.opener&&!window.opener.closed)opener=window.opener}catch(_){}"
           "if(opener){"
             "try{opener.postMessage({app:'LightweaverCardBridge',type:'open-studio',version:");
  script += bridgeVersion;
  script += F(",href:url,editLook:editLook,editPattern:editPattern},lwBridgeLaunch.get('studioOrigin'))}catch(_){}"
             "try{opener.focus()}catch(_){}"
             "return false"
           "}"
           "const opened=window.open(url,'lightweaver-studio');"
           "if(!opened)alert('Allow pop-ups for this page, then tap Open Studio again.');"
           "else try{opened.focus()}catch(_){}"
           "return false"
           "}");
  return script;
}

String studioBridgeScript() {
  String script;
  script.reserve(9200);
  const String bridgeVersion = String(LW_BRIDGE_VERSION);
  // Keep in sync with corsOriginAllowed(): production Studio, the exact
  // primary Pages deployment, and local dev.
  // Bridge protocol (see LW_BRIDGE_VERSION, spliced in below): every reply and
  // the ready handshake carry version:N so Studio can feature-detect the frame
  // relay. The opener origin is carried in a bounded fragment and allowlisted
  // before use, so even the ready handshake never needs postMessage('*').
  script += F("const LW_STUDIO_ORIGINS=['https://light.mandalacodes.com','https://led.mandalacodes.com','https://lightweaver-edw.pages.dev'];"
              "const lwBridgeAllowed=o=>LW_STUDIO_ORIGINS.includes(o)||/^https?:\\/\\/localhost(:\\d+)?$/.test(o)||/^http:\\/\\/127\\.0\\.0\\.1(:\\d+)?$/.test(o);"
              "const lwBridgeRawParams=()=>{"
                "const raw=(location.hash||'').replace(/^#/,'');if(!raw||raw.length>512)return null;"
                "const p=new URLSearchParams(raw);if(p.getAll('studioBridge').length!==1||p.get('studioBridge')!=='1')return null;"
                "return p"
              "};"
              "const lwBridgeParams=()=>{"
                "const p=lwBridgeRawParams(),o=p&&p.get('studioOrigin')||'',utility=p&&p.getAll('bridgeUtility')||[];"
                "return p&&p.getAll('studioOrigin').length===1&&lwBridgeAllowed(o)&&utility.length<=1&&(!utility.length||utility[0]==='1')?p:null"
              "};"
              "const lwBridgeLaunch=lwBridgeParams();"
              "const lwBridgeUtilityIntent=()=>{"
                "const p=lwBridgeLaunch;if(!p)return false;const allowed=['studioBridge','studioOrigin','bridgeUtility'];"
                "return [...p.keys()].every(k=>allowed.includes(k))&&allowed.every(k=>p.getAll(k).length===1)&&p.get('bridgeUtility')==='1'"
              "};"
              "const lwBridgeReadyOrigin=()=>{"
                "if(lwBridgeLaunch)return lwBridgeLaunch.get('studioOrigin');"
                "const p=lwBridgeRawParams();return p&&[...p.keys()].every(k=>k==='studioBridge')?'https://led.mandalacodes.com':''"
              "};"
              "const lwReadyOrigin=lwBridgeReadyOrigin();"
              "const lwPrivateStationIp=raw=>{"
                "if(typeof raw!=='string'||!/^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(raw))return'';"
                "const q=raw.split('.'),n=q.map(Number);if(n.some((v,i)=>v>255||String(v)!==q[i]))return'';"
                "const ok=n[0]===10||(n[0]===172&&n[1]>=16&&n[1]<=31)||(n[0]===192&&n[1]===168);"
                "return ok&&raw!=='192.168.4.1'?raw:''"
              "};"
              "const lwHandoffParams=()=>{"
                "const p=lwBridgeLaunch;if(!p)return null;"
                "const allowed=['studioBridge','wifiHandoff','expectedCardId','expectedBootId','studioOrigin'];"
                "if([...p.keys()].some(k=>!allowed.includes(k))||allowed.some(k=>p.getAll(k).length!==1))return null;"
                "const g=p.get('wifiHandoff')||'',expectedCardId=p.get('expectedCardId')||'',expectedBootId=p.get('expectedBootId')||'',studioOrigin=p.get('studioOrigin')||'';"
                "const handoffGeneration=/^[1-9]\\d{0,9}$/.test(g)?Number(g):0;"
                "if(!Number.isInteger(handoffGeneration)||handoffGeneration>4294967295||!/^lw-[A-Za-z0-9][A-Za-z0-9._:-]{0,60}$/.test(expectedCardId)||(!/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,95}$/.test(expectedBootId))||!lwBridgeAllowed(studioOrigin))return null;"
                "return{handoffGeneration,expectedCardId,expectedBootId,studioOrigin}"
              "};"
              "let lwHandoffAckFlight=null,lwHandoffAckResult=null;"
              "const lwRelayWifiHandoffAck=async ev=>{"
                "const h=lwHandoffParams();if(!h||ev.source!==window.opener||ev.origin!==h.studioOrigin)throw new Error('invalid handoff correlation');"
                "if(lwHandoffAckResult)return lwHandoffAckResult;if(lwHandoffAckFlight)return lwHandoffAckFlight;"
                "lwHandoffAckFlight=(async()=>{"
                  "const pageIp=lwPrivateStationIp(location.hostname);if(!pageIp)throw new Error('handoff acknowledgement requires station IP');"
                  "const r=await fetch('/api/status',{cache:'no-store'});const s=await r.json().catch(()=>null);"
                  "if(!r.ok||!s||s.app!=='Lightweaver'||s.provisioningContractVersion!==1||typeof s.firmwareVersion!=='string'||(!/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,47}$/.test(s.firmwareVersion))||typeof s.buildId!=='string'||(!/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,95}$/.test(s.buildId))||typeof s.knownGoodProject!=='boolean'||typeof s.commandReady!=='boolean'||typeof s.outputReady!=='boolean')throw new Error('fresh card status incomplete');"
                  "const w=s.wifi||{};"
                  "const handoffState=(w.transition==='handoff-ready'&&w.apActive===true)||(w.transition==='handoff-abandoned'&&w.apActive===false);"
                  "if(location.hostname===w.stationIp&&pageIp===w.stationIp&&handoffState&&w.transitionPending===true&&s.cardId===h.expectedCardId&&s.bootId===h.expectedBootId&&w.handoffGeneration===h.handoffGeneration)return post('/api/wifi/handoff-ack',{bootId:h.expectedBootId,handoffGeneration:h.handoffGeneration});"
                  "throw new Error('fresh card status did not match handoff')"
                "})();"
                "try{lwHandoffAckResult=await lwHandoffAckFlight;return lwHandoffAckResult}finally{lwHandoffAckFlight=null}"
              "};"
              "const lwBridgeReply=(ev,msg)=>{try{ev.source&&ev.source.postMessage(Object.assign({app:'LightweaverCardBridge',version:");
  script += bridgeVersion;
  script += F("},msg),ev.origin)}catch(_){}};"
              "const lwBridgeReleaseReasons=['disconnected'];"
              "const lwBridgeReleaseAllowed=(ev,m)=>lwBridgeUtilityActive&&lwBridgeLaunch&&ev.source===window.opener&&ev.origin===lwBridgeLaunch.get('studioOrigin')&&m.payload&&lwBridgeReleaseReasons.includes(m.payload.reason);"
              "const lwCloseBridgeUtility=reason=>{"
                "const utility=$('bridge-utility');if(utility)utility.textContent=reason==='opener-teardown'?'Studio closed — you can close this card window.':'Connection ended — you can close this card window.';"
                "try{sessionStorage.removeItem('lwBridgeUtility')}catch(_){}"
                "try{window.close()}catch(_){}"
              "};"
              "const lwBridgeError=(reason,message)=>Object.assign(new Error(message),{reason});"
              "if(window.opener&&lwReadyOrigin){try{window.opener.postMessage({app:'LightweaverCardBridge',type:'ready',version:");
  script += bridgeVersion;
  script += F(",href:location.href,host:location.host},lwReadyOrigin)}catch(_){}};"
              "if(typeof lwRestoreBridgeUtility==='function')lwRestoreBridgeUtility();"
              "if(typeof window.setInterval==='function')window.setInterval(()=>{if(lwBridgeUtilityActive&&(!window.opener||window.opener.closed))lwCloseBridgeUtility('opener-teardown')},1000);"
              // Frame relay (bridge v1; +start in v3): Studio posts
              // {type:'frame',payload:{pixels:['RRGGBB',...],seg?:n,start?:n>=1}}
              // and this page forwards it into ONE persistent same-origin WebSocket
              // (ws://<own-host>:81/ws) as {seg:[{i:pixels,id?,start?}]} — the firmware's WLED
              // JSON frame path. Text JSON only (binary WS frames are ignored by the
              // firmware). Single-slot pending: a newer frame replaces an unsent one
              // (latest-frame-wins), never a queue — a congested socket must not
              // build a backlog of stale frames. ALL reconnects funnel through
              // lwFrameRetryLater — one pending attempt, doubling backoff capped at
              // 4s — so a burst of incoming frames while the socket is down cannot
              // open a socket per frame (reconnect storm).
              "let lwFrameWs=null,lwFrameNext=null,lwFrameWait=250,lwFrameTimer=null,lwFrameRetry=null,lwFrameLast=0;"
              "const lwFrameLater=(fn,ms)=>{if(lwFrameTimer)return;lwFrameTimer=setTimeout(()=>{lwFrameTimer=null;fn()},ms)};"
              "const lwFrameRetryLater=()=>{if(lwFrameRetry)return;"
                "lwFrameRetry=setTimeout(()=>{lwFrameRetry=null;lwFrameLast=Date.now();lwFrameWait=Math.min(4000,lwFrameWait*2);lwFrameConnect()},"
                "Math.max(0,lwFrameLast+lwFrameWait-Date.now()))};"
              "const lwFrameConnect=()=>{"
                "if(lwFrameWs&&lwFrameWs.readyState<2)return;"
                "try{lwFrameWs=new WebSocket('ws://'+location.hostname+':81/ws')}catch(_){lwFrameWs=null;lwFrameRetryLater();return}"
                "lwFrameWs.onopen=()=>{lwFrameWait=250;lwFrameFlush()};"
                "lwFrameWs.onclose=()=>{lwFrameWs=null;if(lwFrameNext)lwFrameRetryLater()};"
                "lwFrameWs.onerror=()=>{try{lwFrameWs&&lwFrameWs.close()}catch(_){}}"
              "};"
              "const lwFrameFlush=()=>{"
                "if(!lwFrameNext)return lwFrameLastResult;"
                "if(!lwFrameWs||lwFrameWs.readyState>1){lwFrameLastResult={relayed:false,reason:'relay-not-open'};lwFrameRetryLater();return lwFrameLastResult;}" // down: backoff-gated reconnect, never direct
                "if(lwFrameWs.readyState===0){lwFrameLastResult={relayed:false,reason:'relay-connecting'};return lwFrameLastResult;}" // onopen flushes
                "if(lwFrameWs.bufferedAmount>8192){lwFrameLastResult={relayed:false,reason:'relay-congested'};lwFrameLater(lwFrameFlush,40);return lwFrameLastResult;}" // congested: keep only the latest
                "const p=lwFrameNext;lwFrameNext=null;"
                // start (bridge v3): the write offset into the card's pixel
                // buffer, so Studio can split a frame into payload-sized chunks
                // that each land in the right place. Omitted when absent or 0 so
                // a single-chunk frame is byte-identical to the v2 payload.
                "const s={i:p.pixels};if(Number.isInteger(p.seg))s.id=p.seg;"
                "if(Number.isInteger(p.start)&&p.start>0)s.start=p.start;"
                "const frame={seg:[s]};if(p.lwPhysical===1)frame.lwPhysical=1;"
                "try{lwFrameWs.send(JSON.stringify(frame));return lwFrameLastResult={relayed:true,reason:''}}catch(_){lwFrameNext=p;lwFrameLastResult={relayed:false,reason:'relay-send-failed'};try{lwFrameWs.close()}catch(_){};lwFrameRetryLater();return lwFrameLastResult}"
              "};"
              "let lwFrameLastResult={relayed:false,reason:'relay-not-open'};"
              // A reply says relayed only after WebSocket.send returns. Queued frames
              // retain latest-frame-wins/backoff, but never claim delivery early.
              "const lwFrameSend=p=>{if(!p||!Array.isArray(p.pixels))throw lwBridgeError('invalid-payload','frame needs pixels');lwFrameNext=p;return lwFrameFlush()};"
              // Stop: drop any undelivered frame and cancel the scheduled reconnect
              // so a stale frame can't land after cancelStream and re-claim the canvas.
              "const lwFrameCancel=()=>{lwFrameNext=null;if(lwFrameRetry){clearTimeout(lwFrameRetry);lwFrameRetry=null}};"
              // Sound levels (capability soundLevels): Studio's microphone sends
              // [bass, mid, hi] 0..255 about thirty times a second; this relays the
              // latest as the 8-byte binary frame 'L','S',1,seq,bass,mid,hi,0 over
              // the same :81 socket (the HTTPS Studio cannot open ws:// itself).
              // Never queued: a level that cannot go now is already stale.
              "let lwLevelSeq=0;"
              "const lwLevelsSend=p=>{const l=p&&p.levels;if(!Array.isArray(l)||l.length!==3)throw lwBridgeError('invalid-payload','levels needs three numbers');"
                "const b=new Uint8Array(8);b[0]=76;b[1]=83;b[2]=1;lwLevelSeq=(lwLevelSeq+1)&255;b[3]=lwLevelSeq;"
                "for(let i=0;i<3;i++)b[4+i]=Math.max(0,Math.min(255,Math.round(Number(l[i])||0)));"
                "if(!lwFrameWs||lwFrameWs.readyState>1){lwFrameRetryLater();return{relayed:false,reason:'relay-not-open'}}"
                "if(lwFrameWs.readyState===0)return{relayed:false,reason:'relay-connecting'};"
                "if(lwFrameWs.bufferedAmount>8192)return{relayed:false,reason:'relay-congested'};"
                "try{lwFrameWs.send(b);return{relayed:true,reason:''}}catch(_){return{relayed:false,reason:'relay-send-failed'}}};"
              "window.addEventListener('message',async ev=>{"
                "const m=ev.data||{};"
                "if(m.app!=='LightweaverStudioBridge'||!lwBridgeAllowed(ev.origin))return;"
                "if(m.type==='release-bridge'){"
                  "if(!lwBridgeReleaseAllowed(ev,m))return;"
                  "lwBridgeUtilityActive=false;"
                  "lwBridgeReply(ev,{id:m.id,type:m.type,ok:true,response:{released:true}});"
                  "setTimeout(()=>lwCloseBridgeUtility('disconnected'),0);return"
                "}"
                "try{let response=null;"
                  "if(ev.origin==='https://light.mandalacodes.com'){"
                    "if(ev.source!==window.opener||ev.origin!==lwReadyOrigin)throw lwBridgeError('forbidden','client opener mismatch');"
                    "if(!['status','ping','patterns','zones','control','client-playlist','client-pattern','firmware-info'].includes(m.type))throw lwBridgeError('forbidden','client operation unavailable');"
                    "if(m.type==='control'){const p=m.payload||{};const allowed=['on','blackout','syncZones','brightness','patternId','playlist','zone','speed','hueShift','hue','saturation','expectedCardId','expectedRevision','lookTuning'];if(Object.keys(p).some(k=>!allowed.includes(k)))throw lwBridgeError('forbidden','client control unavailable')}"
                  "}"
                  "if(m.type==='client-pattern'){const p=m.payload||{};if(p.method==='GET'&&typeof p.patternId==='string')response=await get('/api/client-pattern?patternId='+encodeURIComponent(p.patternId));else if(p.method==='POST')response=await post('/api/client-pattern',p.body||{});else throw lwBridgeError('invalid-payload','pattern method and id required')}"
                  "else if(m.type==='client-playlist'){const p=m.payload||{};if(p.method==='GET')response=await get('/api/client-playlist');else if(p.method==='POST')response=await post('/api/client-playlist',p.body||{});else throw lwBridgeError('invalid-payload','playlist method required')}"
                  "else "
                  "if(m.type==='status'||m.type==='ping'){response=await get('/api/status')}"
                  "else if(m.type==='zones'){response=await get('/api/zones')}"
                  // The wall check reads what the lights hold (GET /api/frame, binary).
                  // postMessage carries text, so the slice travels as base64.
                  "else if(m.type==='frame'){const p=m.payload||{};const st=Math.max(0,p.start|0),ct=Math.max(0,p.count|0);const r=await fetch('/api/frame?start='+st+'&count='+ct,{cache:'no-store'});if(!r.ok)throw lwBridgeError('frame-unavailable','the card answered '+r.status+' for its frame');const b=new Uint8Array(await r.arrayBuffer());let s='';for(let i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);response={frame:btoa(s)}}"
                  "else if(m.type==='patterns'){response=await get('/api/patterns')}"
                  // Blank-card port probe. GET lists the ports this card can light;
                  // POST pins one so the owner can ask a named port directly instead
                  // of waiting for the sweep to reach it. Relayed because the HTTPS
                  // Studio can only reach the card through this page.
                  "else if(m.type==='beacon-ports'){response=await get('/api/beacon/port')}"
                  "else if(m.type==='beacon-port'){response=await post('/api/beacon/port',m.payload||{})}"
                  "else if(m.type==='firmware-info'){response=await get('/api/firmware-info')}"
                  // card-name: the owner-level name write, relayed on the same footing as
                  // config and owner-capability (Studio opener only; the client allowlist
                  // above never names it). It goes through the exact-write route so the
                  // card id and boot id Studio verified are checked on the card itself.
                  "else if(m.type==='card-name'){const p=m.payload||{};"
                    "if(typeof p.cardName!=='string'||typeof p.expectedCardId!=='string'||typeof p.expectedBootId!=='string'||!p.expectedCardId||!p.expectedBootId)throw lwBridgeError('invalid-payload','card name and exact card identity required');"
                    "const r=await fetch('/api/exact/v1/card-name',{method:'POST',headers:{'Content-Type':'application/json','X-Lightweaver-Card-Id':p.expectedCardId,'X-Lightweaver-Boot-Id':p.expectedBootId},body:JSON.stringify({cardName:p.cardName})});"
                    "response=await r.json().catch(()=>({ok:false}));"
                    "if(!r.ok||response.ok===false)throw lwBridgeError(response.reason||(!r.ok?'http':'runtime-rejected'),response.error||response.reason||('HTTP '+r.status))}"
                  "else if(m.type==='owner-capability'){response=await post('/api/owner/capability',m.payload||{})}"
                  "else if(m.type==='media-begin'||m.type==='media-chunk'||m.type==='media-commit'||m.type==='media-abort'){response=await post('/api/media/'+m.type.slice(6),m.payload||{},30000)}"
                  "else if(m.type==='media-read'){response=await post('/api/media/read',m.payload||{},30000)}"
                  "else if(m.type==='wifi-handoff-ack'){response=await lwRelayWifiHandoffAck(ev)}"
                  "else if(m.type==='levels'){const sent=lwLevelsSend(m.payload||{});response={ok:true,relayed:sent.relayed,wsOpen:!!(lwFrameWs&&lwFrameWs.readyState===1),reason:sent.reason}}"
                  "else if(m.type==='frame'){const sent=lwFrameSend(m.payload||{});response={ok:true,relayed:sent.relayed,wsOpen:!!(lwFrameWs&&lwFrameWs.readyState===1),reason:sent.reason}}"
                  "else if(m.type==='control'){const c=m.payload||{};if(c.cancelStream)lwFrameCancel();response=await post('/api/control',c)}"
                  "else if(m.type==='recover-lights'){response=await post('/api/recover-lights',m.payload||{})}"
                  // clear-project (bridge v5): the non-destructive "clear
                  // temporary setup" relay — clears the saved project, keeps
                  // WiFi, then the card reboots.
                  "else if(m.type==='clear-project'){response=await post('/api/clear-project',m.payload||{})}"
                  "else if(m.type==='wiring-status'){response=await get('/api/wiring/status')}"
                  "else if(m.type==='wiring-candidate'){response=await post('/api/wiring/candidate',m.payload||{})}"
                  "else if(m.type==='wiring-activate'){response=await post('/api/wiring/activate',m.payload||{})}"
                  "else if(m.type==='wiring-confirm'){response=await post('/api/wiring/confirm',m.payload||{})}"
                  "else if(m.type==='wiring-rollback'){response=await post('/api/wiring/rollback',m.payload||{})}"
                  "else if(m.type==='wiring-discover'){response=await post('/api/wiring/discover',m.payload||{})}"
                  "else if(m.type==='reboot'){"
                    "const r=await fetch('/api/reboot',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});"
                    "response=await r.json().catch(()=>({ok:r.ok}));"
                    "if(!r.ok||response.ok===false)throw lwBridgeError(!r.ok?'http':'runtime-rejected',response.error||('HTTP '+r.status));"
                  "}"
                  "else if(m.type==='config'){"
                    "const r=await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(m.payload||{})});"
                    "response=await r.json().catch(()=>({ok:r.ok}));"
                    "if(!r.ok||response.ok===false)throw lwBridgeError(!r.ok?'http':'runtime-rejected',response.error||('HTTP '+r.status));"
                    "const shouldReboot=response.state!=='staged'&&(m.reboot===true||response.requiresReboot===true||(m.reboot==='if-needed'&&response.requiresReboot!==false));"
                    "if(shouldReboot){response.rebooting=true;setTimeout(()=>post('/api/reboot',{}),250)}"
                  "}else{throw lwBridgeError('invalid-payload','unknown bridge request')}"
                  "lwBridgeReply(ev,{id:m.id,type:m.type,ok:true,response})"
                "}catch(e){lwBridgeReply(ev,{id:m.id,type:m.type,ok:false,reason:e&&e.reason||(/^HTTP /.test(e&&e.message||'')?'http':'runtime-rejected'),error:e.message||String(e)})}"
              "});");
  return script;
}

void handleAdvancedRoot();

void handleRoot() {
  RuntimeConfig& cfg = *runtimeConfigPtr;
  bool stationActive = cfg.activeTransport == WIFI_TRANSPORT_STATION;
  bool wifiConfigured = cfg.wifi.ssid.length() > 0;
  bool projectReady = cfg.configValid && cfg.knownGoodProject;
  bool needsWifiSetup = server.hasArg("wifiSetup") || !wifiConfigured || (!stationActive && !projectReady);

  // Pattern controls are truthful only for a valid known-good project. The
  // advanced page distinguishes a missing WiFi connection from a blank card
  // that is already reachable on gallery WiFi.
  //
  // This delegation MUST stay above sendCors(). WebServer::sendHeader appends
  // to _responseHeaders and only clears it inside _prepareHeader on send(), so
  // emitting CORS here and again in handleAdvancedRoot() would put two
  // Access-Control-Allow-Origin values on one setup-page response and every
  // Studio fetch() against "/" would fail with an opaque CORS error.
  // tests/private-network-cors.mjs enforces the single-emit rule for every
  // handler that delegates.
  if (!projectReady || needsWifiSetup) {
    handleAdvancedRoot();
    return;
  }

  sendCors();

  String page;
  page.reserve(8192);
  page += F("<!doctype html><html><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no'>"
            "<meta http-equiv='Cache-Control' content='no-store, no-cache, must-revalidate'>"
            "<meta http-equiv='Pragma' content='no-cache'>"
            "<meta http-equiv='Expires' content='0'>"
            "<title>");
  page += escapeHtml(cfg.pieceName);
  page += F("</title>"
            "<style>"
            "*{box-sizing:border-box;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:manipulation}"
            "html,body{margin:0;background:#050505;color:#f4ede0;font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;-webkit-font-smoothing:antialiased;overscroll-behavior:none;min-height:100%}"
            ".wrap{max-width:520px;margin:0 auto;padding:20px 18px 30px;display:flex;flex-direction:column;gap:16px}"
            ".head{display:flex;justify-content:space-between;align-items:baseline}"
            ".head .title{font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#9a8d75}"
            ".head .piece{font-size:13px;letter-spacing:0.5px;color:#c89b5c}"
            ".card-origin{align-self:flex-start;border:1px solid #5a452d;border-radius:999px;padding:5px 9px;color:#c89b5c;font-size:10px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase}"
            ".grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}"
            ".tile{position:relative;background:#141414;border:1px solid #262626;border-radius:12px;padding:8px;display:flex;flex-direction:column;gap:6px;cursor:pointer;overflow:hidden}"
            ".tile:active,.tile.active,.tile.switching{border-color:#c89b5c;background:#211a12}"
            ".tile-status{position:absolute;top:12px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:4px;padding:4px 6px;border-radius:8px;background:#141414;color:#f4ede0;font-size:10px;white-space:nowrap}"
            ".tile-status:before{content:'';width:8px;height:8px;border:1px solid #c89b5c;border-right-color:transparent;border-radius:50%;animation:scene-spin .7s linear infinite}"
            "@keyframes scene-spin{to{transform:rotate(360deg)}}"
            "@media(prefers-reduced-motion:reduce){.tile-status:before{animation:none}}"
            ".tile-edit{position:absolute;top:7px;right:7px;background:#c89b5c;color:#050505;border:0;border-radius:999px;padding:6px 9px;font-size:10px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;font-family:inherit;box-shadow:0 2px 8px rgba(0,0,0,0.35)}"
            ".tile .name{font-size:12px;font-weight:500;letter-spacing:0.2px;color:#f4ede0;text-align:center}"
            ".active-strip{background:#141414;border:1px solid #262626;border-radius:14px;padding:13px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px}"
            ".active-copy{flex:1;min-width:0}"
            ".active-preview{width:64px;height:48px;border-radius:8px;overflow:hidden;flex-shrink:0;background:#262626;border:1px solid #333}"
            ".active-preview .sw,.active-preview .combo-sw{height:100%;border-radius:0}"
            ".active-strip .kicker{display:block;font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#9a8d75;margin-bottom:2px}"
            ".active-strip strong{font-size:18px;font-weight:600;line-height:1.1}"
            ".active-strip .studio-edit{background:#c89b5c;color:#050505;border:0;border-radius:999px;padding:10px 14px;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;font-family:inherit;white-space:nowrap}"
            ".sw{height:54px;border-radius:6px;overflow:hidden;background-color:#262626;-webkit-transform:translateZ(0);transform:translateZ(0);will-change:background-position}"
            ".combo-sw{height:54px;border-radius:6px;overflow:hidden;background:#262626;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:2px}"
            ".combo-sw .sw{height:100%;border-radius:0}"
            ".sw-aurora{background-color:#2a8a9a;background-image:linear-gradient(90deg,#0a3a4a,#2a8a9a,#4ac0d0,#2a8a9a,#0a3a4a);background-size:200% 100%;animation:flow 6s linear infinite}"
            ".sw-plasma{background-color:#5390d9;background-image:linear-gradient(135deg,#7400b8,#5390d9,#06d6a0,#9bf6ff,#7400b8);background-size:200% 200%;animation:flow 6s linear infinite}"
            ".sw-fire{background-color:#cc2200;background-image:linear-gradient(0deg,#330000,#cc2200,#ff6600,#ffcc00,#fff);animation:flicker 1.2s ease-in-out infinite}"
            ".sw-ocean{background-color:#0077b6;background-image:linear-gradient(180deg,#fff,#7aecff,#0077b6,#03045e);background-size:100% 200%;animation:flow 7s linear infinite}"
            ".sw-sparkle{background-color:#080820;background-image:radial-gradient(circle at 20% 50%,#fff 0%,transparent 8%),radial-gradient(circle at 70% 30%,#fff 0%,transparent 7%),linear-gradient(180deg,#080820,#02020a);animation:flicker 1.8s ease-in-out infinite}"
            ".sw-ember{background-color:#8a2008;background-image:radial-gradient(circle at 30% 50%,#d04a18,#8a2008 40%,#2a0800);animation:flicker 1.5s ease-in-out infinite}"
            ".sw-rainbow{background-color:#f39c12;background-image:linear-gradient(90deg,#e74c3c,#f39c12,#f1c40f,#27ae60,#3498db,#9b59b6,#e74c3c);background-size:200% 100%;animation:flow 4s linear infinite}"
            ".sw-breathe{background-color:#5a3a1a;background-image:radial-gradient(circle at 50% 50%,#c89b5c,#5a3a1a 60%,#1a1208);animation:breathe 3s ease-in-out infinite}"
            ".sw-warm-fade{background:linear-gradient(90deg,#e8bf70,#e39a59,#c85e43,#dc854f)}"
            ".sw-scanner{background-color:#000;background-image:linear-gradient(90deg,#000 0%,#000 30%,#c89b5c 50%,#000 70%,#000 100%);background-size:200% 100%;animation:scan 2.5s linear infinite}"
            ".sw-sunset{background-color:#8a2050;background-image:linear-gradient(90deg,#2a0830,#8a2050,#d04a18,#f1c40f,#d04a18,#8a2050,#2a0830);background-size:200% 100%;animation:flow 9s linear infinite}"
            ".sw-twinkle{background-color:#3a2c1a;background-image:radial-gradient(circle at 20% 40%,#f4ede0 0%,transparent 8%),radial-gradient(circle at 70% 60%,#f4ede0 0%,transparent 6%),radial-gradient(circle at 45% 80%,#f4ede0 0%,transparent 5%),linear-gradient(180deg,#3a2c1a,#1a1208);animation:flicker 2s ease-in-out infinite}"
            ".sw-wave{background-color:#3a3a8a;background-image:linear-gradient(90deg,#1a1a4a,#5c5cc8,#9b9be0,#5c5cc8,#1a1a4a);background-size:200% 100%;animation:flow 5s linear infinite}"
            ".sw-ripple{background-color:#0033aa;background-image:radial-gradient(circle,#fff 0%,#00ccff 20%,#0033aa 50%,#000022 80%);animation:breathe 2.6s ease-in-out infinite}"
            ".sw-lava{background-color:#cc0000;background-image:radial-gradient(ellipse at 30% 70%,#ff4400 0%,#cc0000 30%,#220000 100%);animation:flicker 2.4s ease-in-out infinite}"
            ".sw-meteor{background-color:#000030;background-image:linear-gradient(90deg,#000010,#000030 40%,#8888ff 80%,#fff,#000010);background-size:200% 100%;animation:flow 3s linear infinite}"
            ".sw-chase{background-color:#050510;background-image:linear-gradient(90deg,#050510 0%,#050510 30%,#4cc9f0 48%,#fff 50%,#050510 70%,#050510 100%);background-size:200% 100%;animation:scan 2s linear infinite}"
            ".sw-candle{background-color:#ff7700;background-image:radial-gradient(ellipse at 50% 80%,#fff 0%,#ffee88 10%,#ff7700 40%,#220000 100%);animation:flicker 1.4s ease-in-out infinite}"
            ".sw-lightning{background-color:#050515;background-image:linear-gradient(90deg,#050515,#7070ff,#fff,#7070ff,#050515);animation:flicker 1.1s ease-in-out infinite}"
            ".sw-neon{background-color:#ff00aa;background-image:linear-gradient(90deg,#ff00aa 0 33%,#00ffcc 33% 66%,#ffff00 66%)}"
            ".sw-matrix{background-color:#003b00;background-image:linear-gradient(180deg,#fff,#00ff41 15%,#003b00 60%,#000)}"
            ".sw-heartbeat{background-color:#880011;background-image:radial-gradient(ellipse,#ff0022 0%,#880011 50%,#110003 100%);animation:breathe 1.2s ease-in-out infinite}"
            ".sw-stained{background-color:#ff2200;background-image:conic-gradient(#ff2200,#ffaa00,#00dd44,#0066ff,#cc00ff,#ff2200)}"
            ".sw-confetti{background-color:#080808;background-image:radial-gradient(circle at 20% 30%,#ff0066 0%,transparent 8%),radial-gradient(circle at 70% 60%,#00ff88 0%,transparent 6%),radial-gradient(circle at 45% 75%,#ffcc00 0%,transparent 6%);animation:flicker 1.6s ease-in-out infinite}"
            ".sw-warp{background-color:#000022;background-image:radial-gradient(circle,#fff 0%,#8888ff 10%,#000022 50%,#000 100%);animation:breathe 2s ease-in-out infinite}"
            ".sw-pulse-ring{background-color:#110022;background-image:radial-gradient(circle,#fff 0%,#ff00ff 18%,#110022 62%,#000 100%);animation:breathe 1.8s ease-in-out infinite}"
            ".sw-blocks{background-color:#ff0066;background-image:linear-gradient(90deg,#ff0066 0 20%,#ffcc00 20% 40%,#00cc66 40% 60%,#0099ff 60% 80%,#6633ff 80%)}"
            ".sw-bloom{background-color:#ff5ab3;background-image:radial-gradient(circle,#ffd6f0 0%,#ff5ab3 24%,#46102e 62%,#09030b 100%);animation:breathe 3.2s ease-in-out infinite}"
            ".sw-calm{background-color:#14515c;background-image:linear-gradient(90deg,#071923,#14515c,#1f8076,#14515c,#071923);background-size:200% 100%;animation:flow 9s linear infinite}"
            ".sw-drift{background-color:#d9a8ff;background-image:linear-gradient(90deg,#7fc7ff,#d9a8ff,#ffc2d6,#ffe7a8,#7fc7ff);background-size:200% 100%;animation:flow 8s linear infinite}"
            ".sw-warm-white{background-color:#c89b5c;background-image:linear-gradient(90deg,#3a2c1a,#c89b5c,#f4ede0,#c89b5c,#3a2c1a);background-size:200% 100%;animation:flow 8s linear infinite}"
            ".sw-cool-white{background-color:#5c8ac8;background-image:linear-gradient(90deg,#1a2a3a,#5c8ac8,#e0edf4,#5c8ac8,#1a2a3a);background-size:200% 100%;animation:flow 8s linear infinite}"
            ".sw-photo-white{background-color:#c8b89c;background-image:linear-gradient(90deg,#3a3328,#c8b89c,#f4ede0,#c8b89c,#3a3328);background-size:200% 100%;animation:flow 10s linear infinite}"
            ".sw-custom-color{background-color:#c89b5c;background-image:linear-gradient(90deg,#e74c3c,#f39c12,#f1c40f,#27ae60,#3498db,#9b59b6,#e74c3c)}"
            ".color-panel{background:#141414;border:1px solid #c89b5c;border-radius:14px;padding:14px;display:none;flex-direction:column;gap:12px}"
            ".color-panel.open{display:flex}"
            ".color-row{display:flex;align-items:center;gap:12px}"
            ".color-row .lbl{font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#9a8d75;flex-shrink:0;width:64px}"
            ".color-row .val{font-size:11px;color:#c89b5c;font-family:ui-monospace,SF Mono,monospace;flex-shrink:0;min-width:30px;text-align:right}"
            ".hue-slider{flex:1;-webkit-appearance:none;height:22px;border-radius:11px;background:linear-gradient(90deg,#e74c3c,#f39c12,#f1c40f,#27ae60,#3498db,#9b59b6,#e74c3c);outline:none;padding:0}"
            ".hue-slider::-webkit-slider-thumb{-webkit-appearance:none;width:32px;height:32px;border-radius:50%;background:#f4ede0;border:3px solid #050505;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,0.5)}"
            ".hue-slider::-moz-range-thumb{width:32px;height:32px;border-radius:50%;background:#f4ede0;border:3px solid #050505;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,0.5)}"
            ".sat-slider{flex:1;-webkit-appearance:none;height:14px;border-radius:7px;background:#262626;outline:none}"
            ".sat-slider::-webkit-slider-thumb{-webkit-appearance:none;width:28px;height:28px;border-radius:50%;background:#c89b5c;cursor:pointer;border:0;box-shadow:0 2px 6px rgba(0,0,0,0.5)}"
            ".sat-slider::-moz-range-thumb{width:28px;height:28px;border-radius:50%;background:#c89b5c;cursor:pointer;border:0;box-shadow:0 2px 6px rgba(0,0,0,0.5)}"
            ".swatch-large{height:42px;border-radius:8px;border:1px solid #262626;transition:background-color 0.1s}"
            ".toggles{display:flex;gap:10px}"
            ".toggle{flex:1;background:#0a0a0a;border:1px solid #333;color:#9a8d75;padding:12px 10px;border-radius:10px;cursor:pointer;font-family:inherit;display:flex;flex-direction:column;align-items:center;gap:3px;text-align:center}"
            ".toggle .t-name{font-size:12px;letter-spacing:1.2px;text-transform:uppercase;color:#f4ede0;font-weight:500}"
            ".toggle .t-sub{font-size:10px;color:#6a6055;letter-spacing:0.3px;text-transform:none;line-height:1.3}"
            ".toggle.on{background:#c89b5c;border-color:#c89b5c}"
            ".toggle.on .t-name{color:#050505}"
            ".toggle.on .t-sub{color:#3a2c1a}"
            ".pill-row{display:flex;gap:8px}"
            ".pill{flex:1;border:0;color:#050505;padding:10px 8px;border-radius:24px;font-size:11px;letter-spacing:1.2px;text-transform:uppercase;cursor:pointer;font-family:inherit;font-weight:600;opacity:0.7;transition:opacity 0.15s}"
            ".pill.on{opacity:1;box-shadow:0 0 0 2px #c89b5c}"
            // Section row — only rendered when the card reports more than one
            // zone (see renderSections()). Same dark-card/gold-accent language
            // as the rest of the page, distinct from .pill (which carries
            // per-pattern gradient swatches) since these are plain word labels.
            ".section-row{display:none;gap:8px;flex-wrap:wrap}"
            ".section-row.on{display:flex}"
            ".section-pill{flex:1 1 auto;min-width:64px;background:#141414;border:1px solid #262626;color:#9a8d75;padding:9px 12px;border-radius:24px;font-size:11px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;font-family:inherit;font-weight:600}"
            ".section-pill.on{background:#c89b5c;border-color:#c89b5c;color:#050505}"
            "@keyframes flow{0%{background-position:0 0}100%{background-position:200% 0}}"
            "@keyframes scan{0%{background-position:100% 0}100%{background-position:-100% 0}}"
            "@keyframes flicker{0%,100%{opacity:0.9}25%{opacity:1}50%{opacity:0.7}75%{opacity:1}}"
            "@keyframes breathe{0%,100%{transform:scale(1);opacity:0.6}50%{transform:scale(1.05);opacity:1}}"
            ".bright{background:#141414;border:1px solid #262626;border-radius:14px;padding:18px 18px;display:flex;align-items:center;gap:14px}"
            ".bright .lbl{font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#9a8d75;flex-shrink:0}"
            ".bright .val{font-size:12px;color:#c89b5c;font-family:ui-monospace,SF Mono,monospace;flex-shrink:0;min-width:36px;text-align:right}"
            "input[type=range]{flex:1;-webkit-appearance:none;height:14px;border-radius:7px;background:#262626;outline:none;margin:0}"
            "input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:28px;height:28px;border-radius:50%;background:#c89b5c;cursor:pointer;border:0;box-shadow:0 2px 6px rgba(0,0,0,0.5)}"
            "input[type=range]::-moz-range-thumb{width:28px;height:28px;border-radius:50%;background:#c89b5c;cursor:pointer;border:0;box-shadow:0 2px 6px rgba(0,0,0,0.5)}"
            ".foot{display:flex;justify-content:space-between;align-items:center;padding:4px 4px 0}"
            ".off-btn{background:transparent;border:1px solid #333;color:#f4ede0;padding:8px 18px;border-radius:20px;font-size:12px;letter-spacing:1px;text-transform:uppercase;font-family:inherit;cursor:pointer}"
            ".off-btn.on{background:#c89b5c;color:#0a0a0a;border-color:#c89b5c}"
            // Lights switch — F23c: a real toggle switch (track + knob, CSS
            // only) replaces the old text-only button whose "off" label never
            // read as "press me to turn back on". role='switch'/aria-checked
            // carry the state (checked = lights ON); .switch.on is the visual
            // "lights are on" state, the mirror image of the old .off-btn.on
            // (which meant "pressed / blacked out").
            ".lights-row{display:flex;align-items:center;gap:8px}"
            ".lights-row .lights-name{font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#9a8d75}"
            ".switch{background:transparent;border:0;padding:0;margin:0;cursor:pointer;line-height:0;flex-shrink:0}"
            ".switch-track{display:block;width:36px;height:20px;border-radius:10px;background:#262626;border:1px solid #333;position:relative;transition:background 0.15s ease,border-color 0.15s ease}"
            ".switch-track .switch-knob{position:absolute;top:1px;left:1px;width:16px;height:16px;border-radius:50%;background:#f4ede0;transition:transform 0.15s ease}"
            ".switch.on .switch-track{background:#c89b5c;border-color:#c89b5c}"
            ".switch.on .switch-track .switch-knob{transform:translateX(16px);background:#0a0a0a}"
            ".switch-state{font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#f4ede0;min-width:22px}"
            ".set-link{background:transparent;border:0;color:#5a5247;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;cursor:pointer;font-family:inherit;padding:8px 0;text-decoration:none}"
            ".studio-link{color:#c89b5c}"
            ".set-link:active{color:#c89b5c}"
            ".handoff{background:#141414;border:1px solid #c89b5c;border-radius:14px;padding:16px 18px;color:#f4ede0;font-size:14px;line-height:1.45}"
            ".handoff.ok{border-color:#7fb069;color:#7fb069}.handoff.err{border-color:#e07856;color:#e07856}"
            ".control-error{display:none;align-items:center;gap:10px;background:#1d1110;border:1px solid #5a2a2a;border-radius:10px;padding:9px 11px;color:#e8a58d;font-size:12px;line-height:1.35}"
            ".control-error.on{display:flex}.control-error span{flex:1}.control-error button{background:transparent;border:1px solid #e07856;color:#e8a58d;border-radius:16px;padding:6px 11px;font-family:inherit;font-size:10px;font-weight:600;letter-spacing:1px;text-transform:uppercase;cursor:pointer}"
            ".grid.pending .tile{pointer-events:none}.grid.pending .tile:not(.active,.switching){opacity:.55}"
            "button:disabled,input:disabled{opacity:0.45;cursor:not-allowed}"
            ".drawer{background:#141414;border:1px solid #262626;border-radius:14px;padding:0;margin-top:12px;display:none;flex-direction:column;overflow:hidden}"
            ".drawer.open{display:flex}"
            ".drawer .field{display:block;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#9a8d75;margin:14px 0 6px;padding:0 18px}"
            ".drawer input[type=text]{margin:0 18px;width:calc(100% - 36px);background:#0a0a0a;color:#f4ede0;border:1px solid #333;border-radius:8px;padding:12px;font-size:16px;font-family:inherit}"
            ".drawer input[type=text]:focus{outline:none;border-color:#c89b5c}"
            ".drawer-row{padding:0 18px;margin-top:14px;display:flex;gap:10px;flex-wrap:wrap}"
            ".drawer-row .ghost{flex:1;background:transparent;border:1px solid #333;color:#f4ede0;padding:12px;border-radius:10px;font-size:12px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;font-family:inherit;text-align:center}"
            ".drawer-row .primary{flex:1;background:#c89b5c;border:0;color:#050505;padding:12px;border-radius:10px;font-size:12px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;font-family:inherit;font-weight:500}"
            ".drawer-row .danger{flex:1;background:#3a1f1f;border:1px solid #5a2a2a;color:#e07856;padding:12px;border-radius:10px;font-size:12px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;font-family:inherit}"
            ".drawer-note{padding:12px 18px 18px;font-size:11px;color:#5a5247;font-family:ui-monospace,SF Mono,monospace;border-top:1px solid #1f1f1f;margin-top:6px}"
            ".drawer-msg{padding:0 18px;margin:12px 0 0;font-size:12px;color:#9a8d75}"
            ".drawer-msg.ok{color:#7fb069}"
            ".drawer-msg.err{color:#e07856}"
            // External-stream banner. Same dark background + bronze accent as
            // .color-panel, but a single horizontal row that sits above the
            // pattern grid only while Art-Net / WLED-realtime is driving us.
            ".stream-banner{display:none;background:#141414;border:1px solid #c89b5c;border-radius:14px;padding:12px 14px;align-items:center;gap:12px;transition:opacity 0.35s}"
            ".stream-banner.on{display:flex}"
            ".stream-banner.fading{opacity:0}"
            ".stream-banner .dot{width:8px;height:8px;border-radius:50%;background:#c89b5c;flex-shrink:0;animation:breathe 1.6s ease-in-out infinite}"
            ".stream-banner .msg{flex:1;font-size:12px;letter-spacing:0.4px;color:#f4ede0}"
            ".stream-banner .msg b{color:#c89b5c;font-weight:600}"
            ".stream-banner .cancel{background:transparent;border:1px solid #c89b5c;color:#c89b5c;padding:8px 14px;border-radius:18px;font-size:11px;letter-spacing:1px;text-transform:uppercase;font-family:inherit;cursor:pointer;flex-shrink:0}"
            ".stream-banner .cancel:active{background:#c89b5c;color:#050505}"
            // While streaming, pattern tiles look disabled — they're not
            // controlling anything until the external source stops.
            ".grid.streaming .tile{pointer-events:none;opacity:0.35;filter:grayscale(0.8)}"
            "</style></head><body><div class='wrap'>"
            "<div class='head'>"
              "<span class='title'>Lightweaver</span>");
  if (cfg.pieceName.length() > 0 && cfg.pieceName != "Lightweaver") {
    page += F("<span class='piece'>");
    page += escapeHtml(cfg.pieceName);
    page += F("</span>");
  }
  page += F("</div><div class='card-origin'>On this Lightweaver card</div>");
  // AP-fallback with saved credentials: the card has a home network configured
  // but couldn't join it (wrong password, network down, out of range). Surface
  // that clearly instead of leaving the visitor on a dead end — offer a way to
  // re-enter WiFi credentials (reset-wifi reboots into the setup form).
  if (!stationActive && wifiConfigured) {
    page += F("<div class='handoff err' id='wifi-warn'>"
              "<strong>WiFi isn&#39;t connecting.</strong> This card couldn&#39;t join \"");
    page += escapeHtml(cfg.wifi.ssid);
    page += F("\". The card will retry automatically while this setup network stays available. "
              "Open network setup to check the name, password, and 2.4 GHz router settings:"
              "<button class='off-btn' id='wifi-retry-btn' type='button' style='display:block;margin-top:10px'>Change network</button>"
              "</div>");
  }
  page += F("<div class='stream-banner' id='stream-banner'>"
              "<span class='dot'></span>"
              "<span class='msg'>Streaming from <b id='stream-src'>external source</b></span>"
              "<button class='cancel' id='stream-cancel' type='button'>Cancel stream</button>"
            "</div>"
            "<div class='active-strip'>"
              "<span class='active-preview' id='active-preview'></span>"
              "<span class='active-copy'><span class='kicker'>Selected pattern</span><strong id='active-name'>—</strong></span>"
              "<button class='studio-edit' id='edit-studio' type='button'>Edit in Studio</button>"
            "</div>"
            "<div class='control-error' id='control-error' role='status' aria-live='polite'>"
              "<span id='control-error-text'></span>"
              "<button id='control-retry' type='button'>Retry</button>"
            "</div>"
            "<div class='color-panel' id='color-panel'>"
              "<div class='swatch-large' id='color-swatch'></div>"
              "<div class='color-row'><span class='lbl'>Hue</span>"
                "<input type='range' class='hue-slider' min='0' max='255' value='32' id='hue-slider'>"
                "<span class='val' id='hue-val'>32</span></div>"
              "<div class='color-row'><span class='lbl'>Saturation</span>"
                "<input type='range' class='sat-slider' min='0' max='255' value='230' id='sat-slider'>"
                "<span class='val' id='sat-val'>230</span></div>"
              "<div class='toggles'>"
                "<button class='toggle' id='breathe-btn'>"
                  "<span class='t-name'>Breathe</span>"
                  "<span class='t-sub'>slow fade in &amp; out</span>"
                "</button>"
                "<button class='toggle' id='drift-btn'>"
                  "<span class='t-name'>Drift</span>"
                  "<span class='t-sub'>slowly cycle hues</span>"
                "</button>"
              "</div>"
              "<div class='pill-row' id='drift-palette-row'>"
                "<button class='pill' data-lo='0' data-hi='60' id='pal-warm' style='background:linear-gradient(90deg,#8a2008,#d04a18,#f1c40f)'>Warm</button>"
                "<button class='pill' data-lo='130' data-hi='200' id='pal-cool' style='background:linear-gradient(90deg,#0a3a4a,#2a8a9a,#5c5cc8)'>Cool</button>"
                "<button class='pill' data-lo='0' data-hi='255' id='pal-rainbow' style='background:linear-gradient(90deg,#e74c3c,#f39c12,#27ae60,#3498db,#9b59b6)'>Rainbow</button>"
              "</div>"
            "</div>"
            "<div class='bright'>"
              "<span class='lbl'>Brightness</span>"
              "<input type='range' min='2' max='100' value='100' id='b-slider' disabled>"
              "<span class='val' id='b-val'>100%</span>"
            "</div>"
            "<div class='bright'>"
              "<span class='lbl'>Speed</span>"
              "<input type='range' min='0' max='100' value='50' id='s-slider'>"
              "<span class='val' id='s-val'>1.00\xC3\x97</span>"
            "</div>"
            "<div class='bright'>"
              "<span class='lbl'>Hue shift</span>"
              "<input type='range' min='-128' max='128' value='0' id='h-slider'>"
              "<span class='val' id='h-val'>0</span>"
            "</div>"
            "<div class='section-row' id='section-row'></div>"
            "<div class='grid' id='grid'></div>"
            "<div class='foot'>"
              "<div class='lights-row'>"
                "<span class='lights-name'>Lights</span>"
                "<button class='switch' id='off-btn' type='button' role='switch' aria-checked='true' disabled>"
                  "<span class='switch-track'><span class='switch-knob'></span></span>"
                "</button>"
                "<span class='switch-state' id='off-btn-state'>On</span>"
              "</div>"
              "<a class='set-link studio-link' id='studio-link' href='");
  page += escapeHtml(studioBridgeUrl(cfg));  // hostname/IP are user-settable; keep them inside the quoted attribute
  page += F("' target='_blank' onclick=\"return lwOpenStudio(event,this.href)\">Open Lightweaver Studio</a>"
              "<button class='set-link' id='set-toggle' type='button'>Settings</button>"
            "</div>"
            "<div class='drawer' id='drawer'>"
              "<label class='field'>Piece name</label>"
              "<input type='text' id='rn-piece' value='");
  page += escapeHtml(cfg.pieceName);
  page += F("'>"
              "<label class='field'>Hostname</label>"
              "<input type='text' id='rn-host' value='");
  page += escapeHtml(cfg.activeHostname.length() ? cfg.activeHostname : cfg.wifi.hostname);
  page += F("'>"
              "<div class='drawer-row'>"
                "<button class='primary' id='rn-save' type='button'>Save names</button>"
              "</div>"
              "<div class='drawer-row'>"
                "<button class='ghost' id='identify' type='button'>Identify (3 flashes)</button>"
              "</div>"
              "<div class='drawer-row'>"
                "<button class='ghost' id='reboot' type='button'>Reboot</button>"
                "<button class='ghost' id='change-wifi' type='button'>Change network</button>"
              "</div>"
              "<div class='drawer-row'>"
                "<button class='danger' id='factory' type='button'>Factory reset</button>"
              "</div>"
              "<label class='field'>Paste designer config</label>"
              "<textarea id='cfg-paste' placeholder='Paste the JSON shown in the designer when direct save was blocked' style='margin:0 18px;width:calc(100% - 36px);background:#0a0a0a;color:#f4ede0;border:1px solid #333;border-radius:8px;padding:12px;font-size:12px;font-family:ui-monospace,SF Mono,monospace;min-height:120px;box-sizing:border-box;resize:vertical'></textarea>"
              "<div class='drawer-row'>"
                "<button class='primary' id='cfg-apply' type='button'>Apply config</button>"
              "</div>"
              "<p class='drawer-msg' id='set-msg'></p>"
              "<div class='drawer-note' id='fw-info'>\xE2\x80\x94</div>"
            "</div>"
            "</div>"
            "<script>"
            "const $=id=>document.getElementById(id);"
            "const request=async(p,options={},timeoutMs=5000)=>{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMs);try{const r=await fetch(p,{...options,cache:'no-store',signal:controller.signal});const j=await r.json();if(!r.ok||j.ok===false)throw new Error(j.error||('HTTP '+r.status));return j}catch(e){if(controller.signal.aborted)throw new Error('The card did not answer in time. Check the connection and retry.');throw e}finally{clearTimeout(timer)}};"
            "const post=(p,b,timeoutMs)=>request(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})},timeoutMs);"
            "const get=(p,timeoutMs)=>request(p,{},timeoutMs);");
  page += studioOpenScript();
  page += studioBridgeScript();
  page += F(
            "const showHandoff=(text,kind)=>{let el=$('handoff');if(!el){el=document.createElement('div');el.id='handoff';document.querySelector('.wrap').prepend(el)}el.className='handoff '+(kind||'');el.textContent=text};"
            "let controlRetry=null,controlErrorOwner=null;"
            "const clearControlError=owner=>{if(owner&&controlErrorOwner&&owner!==controlErrorOwner)return;controlRetry=null;controlErrorOwner=null;$('control-error').classList.remove('on');$('control-error-text').textContent=''};"
            "const showControlError=(message,retry,owner)=>{controlRetry=retry;controlErrorOwner=owner;$('control-error-text').textContent=message;$('control-error').classList.add('on')};"
            "$('control-retry').onclick=()=>{const retry=controlRetry;if(retry)retry()};"
            "const b64urlDecode=s=>{s=(s||'').replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';const bin=atob(s);const bytes=[];for(let i=0;i<bin.length;i++)bytes.push('%'+bin.charCodeAt(i).toString(16).padStart(2,'0'));return decodeURIComponent(bytes.join(''))};"
            "let hashInstallTail=Promise.resolve(),hashInstallGeneration=0;const hashInstallFlights=new Map();"
            "const installFromHash=()=>{try{const generation=++hashInstallGeneration;const sourceHash=location.hash||'';const hash=sourceHash.replace(/^#/,'');if(!hash)return Promise.resolve();const params=new URLSearchParams(hash);const payload=params.get('lwconfig');if(!payload)return Promise.resolve();const existing=hashInstallFlights.get(payload);if(existing){existing.generation=generation;return existing.promise}const entry={generation,promise:null};const job=hashInstallTail.then(async()=>{if(entry.generation!==hashInstallGeneration)return;try{showHandoff('Saving Studio package to this card...');const json=b64urlDecode(payload);const r=await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:json});const j=await r.json().catch(()=>({}));if(!r.ok||j.ok===false){showHandoff(j.error||'Could not save Studio package.','err');return}const currentParams=new URLSearchParams((location.hash||'').replace(/^#/,''));const current=currentParams.get('lwconfig')===payload;if(current)history.replaceState(null,'',location.pathname+location.search);if(j.state==='staged'){showHandoff('New wiring is staged. Return to Studio to run the safe physical test. Your working setup is unchanged.','ok');return}showHandoff('Saved on the card.','ok');if(current&&j.requiresReboot===true&&currentParams.get('reboot')==='1')setTimeout(()=>post('/api/reboot',{}),300)}catch(e){showHandoff(e.message||'Could not read Studio package.','err')}});entry.promise=job;hashInstallFlights.set(payload,entry);hashInstallTail=job.finally(()=>{if(hashInstallFlights.get(payload)===entry)hashInstallFlights.delete(payload)});return job}catch(e){showHandoff(e.message||'Could not read Studio package.','err');return Promise.resolve()}};"
            "window.addEventListener('hashchange',installFromHash);installFromHash();"
            "let patterns=[],currentId='',blackoutOn=false;"
            // Section selector — '' means Whole piece (broadcast, the
            // pre-existing behaviour); a zone id means every control below
            // targets that one zone with syncZones:false. zones holds the raw
            // GET /api/zones snapshot; zoneCurrentId tracks which pattern tile
            // is active while a specific section is selected (currentId keeps
            // doing that job for Whole piece, via sceneControl below).
            /*LW_SECTION_SELECTOR_START*/
            "let zones=[],sectionTarget='',zoneCurrentId='',pendingSceneId='';"
            "const currentZone=()=>zones.find(x=>x.id===sectionTarget)||zones[0]||{};"
            "const activeIdNow=()=>sectionTarget?zoneCurrentId:currentId;"
            "const zoneField=()=>sectionTarget?{zone:sectionTarget,syncZones:false}:{};"
            // Assigned inside the boot hydration IIFE below (once zones/patterns
            // are loaded); reassigned there rather than declared with a body
            // here so a section switch and the initial boot render share one
            // implementation. renderSections() itself needs none of the fields
            // that implementation reads, so it lives up here, callable from
            // both the boot IIFE and every section pill's onclick.
            "let applySectionState=()=>{};"
            "const renderSections=()=>{const row=$('section-row');row.innerHTML='';if(zones.length<2){row.classList.remove('on');return}row.classList.add('on');"
              "const mk=(id,label)=>{const b=document.createElement('button');b.type='button';b.className='section-pill'+(id===sectionTarget?' on':'');b.textContent=label;b.onclick=()=>{if(id===sectionTarget||pendingSceneId)return;sectionTarget=id;renderSections();applySectionState()};return b};"
              "row.appendChild(mk('','Whole piece'));"
              "zones.forEach(z=>row.appendChild(mk(z.id,z.label||z.id)))"
            "};"
            /*LW_SECTION_SELECTOR_END*/
            "let customHue=32,customSat=230,customBreathe=false,customDrift=false,driftMin=0,driftMax=255;"
            "const swClass=id=>'sw-'+id.replace(/[^a-z0-9-]/g,'-');"
            "const selectedPattern=()=>patterns.find(x=>x.id===activeIdNow())||null;"
            "const studioUrlForPattern=id=>{const link=$('studio-link');let url=(link&&link.href)||'';try{const u=new URL(url,location.href);const pat=patterns.find(x=>x.id===id);if(id){if(pat&&pat.mode==='combo')u.searchParams.set('editLook',id);else u.searchParams.set('editPattern',id)}u.hash='#screen=card&section=overview';return u.href}catch(_){return url}};"
            "const openPatternStudio=(e,id)=>lwOpenStudio(e,studioUrlForPattern(id||activeIdNow()));"
            "$('edit-studio').onclick=e=>openPatternStudio(e,activeIdNow());"
            /*LW_CONFIRMED_CONTROL_START*/
            "const makeConfirmedControl=({initial,render,setDisabled,send,description})=>{let confirmed=initial,activeRequest=0,failed=null,state='idle';const owner={};const request=async value=>{const requestId=++activeRequest;failed=null;state='pending';setDisabled(true,value);render(value);try{await send(value);if(requestId!==activeRequest)return;confirmed=value;state='confirmed';setDisabled(false);render(confirmed);clearControlError(owner)}catch(error){if(requestId!==activeRequest)return;failed=value;state='failed';setDisabled(false);render(confirmed);showControlError('Could not '+description+'. '+((error&&error.message)||'Try again.'),retry,owner)}};const retry=()=>{if(failed===null)return Promise.resolve();const value=failed;clearControlError(owner);return request(value)};const setConfirmed=value=>{activeRequest++;confirmed=value;failed=null;state='confirmed';render(value);setDisabled(false);clearControlError(owner)};const snapshot=()=>({state,confirmed,failed,activeRequest});return{request,retry,setConfirmed,snapshot}};"
            /*LW_CONFIRMED_CONTROL_END*/
            "const controlPost=async body=>{const payload=await post('/api/control',body);if(payload.ok!==true)throw new Error('The card did not confirm the change.');return payload};"
            // Generic coalescing sender per field
            "const makeSender=key=>{let pending=null,inflight=false;const flush=async()=>{if(inflight||pending===null)return;inflight=true;const v=pending;pending=null;try{await post('/api/control',{[key]:v,...zoneField()})}catch(e){}finally{inflight=false;if(pending!==null)flush()}};return v=>{pending=v;flush()}};"
            "const sendHue=makeSender('hue');"
            "const sendSat=makeSender('saturation');"
            "const sendSpeed=makeSender('speed');"
            "const sendHueShift=makeSender('hueShift');"
            // Speed slider is non-linear: 0..100 -> 0.05x..3x with ^1.63 curve.
            // Slider midpoint (50) maps to 1.0x; the bottom half spans 0.05x to 1x
            // (extra-slow meditation range with plenty of fine control), the top
            // half spans 1x to 3x. Floor is 0.05x because below that the Breathe
            // pattern's beat-rate math rounds to zero BPM and visibly freezes.
            "const speedFromSlider=v=>{const t=Math.pow(v/100,1.63);return 0.05+t*2.95};"
            "const sliderFromSpeed=s=>{const t=Math.max(0,Math.min(1,(s-0.05)/2.95));return Math.round(Math.pow(t,1/1.63)*100)};"
            "$('s-slider').oninput=e=>{const sp=speedFromSlider(parseInt(e.target.value,10));$('s-val').textContent=sp.toFixed(2)+'\xC3\x97';sendSpeed(sp)};"
            "$('h-slider').oninput=e=>{const v=parseInt(e.target.value,10);$('h-val').textContent=v;sendHueShift(v)};"
            // Hue helpers — FastLED hue 0..255 to CSS HSL deg 0..360
            "const hueToHsl=(h,s)=>{return 'hsl('+(h/255*360)+','+(s/255*100)+'%,50%)'};"
            "const patternIdsFor=p=>{const z=Array.isArray(p&&p.zones)?p.zones.filter(x=>x&&x.patternId):[];return z.length?z.map(x=>x.patternId):[(p&&p.runtimePatternId)||(p&&p.preset)||(p&&p.id)||'aurora']};"
            "const swatchHtml=p=>{const ids=patternIdsFor(p).slice(0,4);if(ids.length>1)return '<div class=\"combo-sw\">'+ids.map(id=>'<span class=\"sw '+swClass(id)+'\"></span>').join('')+'</div>';const id=ids[0]||'aurora';let h='<div class=\"sw '+swClass(id)+'\"';if(id==='custom-color')h+=' style=\"background:'+hueToHsl(customHue,customSat)+'\"';return h+'></div>'};"
            "const renderColorPanel=()=>{"
              "$('color-swatch').style.background=hueToHsl(customHue,customSat);"
              "$('hue-val').textContent=customHue;"
              "$('sat-val').textContent=customSat;"
              "$('hue-slider').value=customHue;"
              "$('sat-slider').value=customSat;"
              "$('breathe-btn').classList.toggle('on',customBreathe);"
              "$('drift-btn').classList.toggle('on',customDrift);"
              "$('pal-warm').classList.toggle('on',driftMin===0&&driftMax===60);"
              "$('pal-cool').classList.toggle('on',driftMin===130&&driftMax===200);"
              "$('pal-rainbow').classList.toggle('on',driftMin===0&&driftMax===255)"
            "};"
            "const showColorPanel=show=>{$('color-panel').classList.toggle('open',show)};"
            "$('hue-slider').oninput=e=>{customHue=parseInt(e.target.value,10);renderColorPanel();sendHue(customHue)};"
            "$('sat-slider').oninput=e=>{customSat=parseInt(e.target.value,10);renderColorPanel();sendSat(customSat)};"
            "$('breathe-btn').onclick=async()=>{customBreathe=!customBreathe;renderColorPanel();await post('/api/control',{breathe:customBreathe,...zoneField()})};"
            "$('drift-btn').onclick=async()=>{customDrift=!customDrift;renderColorPanel();await post('/api/control',{drift:customDrift,...zoneField()})};"
            "const setPalette=async(lo,hi)=>{driftMin=lo;driftMax=hi;if(!customDrift){customDrift=true}renderColorPanel();await post('/api/control',{drift:customDrift,driftMin:lo,driftMax:hi,...zoneField()})};"
            "$('pal-warm').onclick=()=>setPalette(0,60);"
            "$('pal-cool').onclick=()=>setPalette(130,200);"
            "$('pal-rainbow').onclick=()=>setPalette(0,255);"
            // The tile being requested is separate from the last confirmed look.
            "const setScenePending=(on,id)=>{pendingSceneId=on?id:'';const grid=$('grid');grid.classList.toggle('pending',on);grid.setAttribute('aria-busy',String(on));$('control-retry').disabled=on};"
            // Pattern grid
            "const renderPat=()=>{const g=$('grid');g.innerHTML='';const active=selectedPattern();$('active-name').textContent=active?active.label:'Choose a pattern';$('active-preview').innerHTML=active?swatchHtml(active):'';patterns.forEach(p=>{"
              "const activeTile=p.id===activeIdNow();"
              "const el=document.createElement('div');el.className='tile'+(activeTile?' active':'')+(p.id===pendingSceneId?' switching':'');"
              // Label set via textContent (not innerHTML concat) — pattern labels
              // come from stored config and must not be interpreted as HTML.
              "el.innerHTML=swatchHtml(p)+'<div class=\"name\"></div>'+(activeTile?'<button class=\"tile-edit\" type=\"button\">Edit</button>':'')+(p.id===pendingSceneId?'<span class=\"tile-status\">Switching&hellip;</span>':'');"
              "el.querySelector('.name').textContent=p.label;"
              "const edit=el.querySelector('.tile-edit');if(edit)edit.onclick=e=>{e.stopPropagation();openPatternStudio(e,p.id)};"
              "el.setAttribute('aria-disabled',$('grid').classList.contains('pending')?'true':'false');"
              "el.onclick=()=>{if(pendingSceneId||p.id===activeIdNow())return;if(sectionTarget){sendZonePattern(p.id)}else{sceneControl.request(p.id)}};"
              "g.appendChild(el)"
            "})};"
            // Whole-piece scene taps: unchanged from before the Section
            // selector existed — always broadcasts to every zone. A specific
            // section's taps go through sendZonePattern below instead.
            "const sceneControl=makeConfirmedControl({initial:currentId,description:'change scene',render:value=>{if(!pendingSceneId)currentId=value;renderPat();showColorPanel(activeIdNow()==='custom-color')},setDisabled:setScenePending,send:async value=>{const payload=await controlPost({patternId:value,syncZones:true});if(payload.appliedPatternId!==value)throw new Error('Card did not confirm the requested scene.');return payload}});"
            // Section-targeted scene taps. A zone-targeted commit's
            // appliedPatternId is whole-piece truth (empty unless every zone
            // now agrees), so confirmation reads confirmedLook instead — the
            // response field that names the actual applied zone + pattern.
            "const sendZonePattern=async(id,target=sectionTarget)=>{if(pendingSceneId||!target||target!==sectionTarget||id===activeIdNow())return;setScenePending(true,id);renderPat();try{const payload=await controlPost({patternId:id,...zoneField()});const confirmedOk=payload.confirmedLook&&payload.confirmedLook.patternId===id&&payload.confirmedLook.zone===target;if(!confirmedOk)throw new Error('Card did not confirm the requested scene.');zoneCurrentId=id;showColorPanel(id==='custom-color');clearControlError('zone-pattern')}catch(e){showControlError('Could not change scene. '+((e&&e.message)||'Try again.'),()=>sendZonePattern(id,target),'zone-pattern')}finally{setScenePending(false);renderPat()}};"
            "const brightnessControl=makeConfirmedControl({initial:1,description:'change brightness',render:value=>{const pct=Math.round(value*100);$('b-slider').value=pct;$('b-val').textContent=pct+'%'},setDisabled:on=>{$('b-slider').disabled=on},send:value=>controlPost({brightness:value,...zoneField()})});"
            "const blackoutControl=makeConfirmedControl({initial:blackoutOn,description:'change blackout',render:value=>{blackoutOn=value;const lightsOn=!value;$('off-btn').classList.toggle('on',lightsOn);$('off-btn').setAttribute('aria-checked',lightsOn?'true':'false');$('off-btn-state').textContent=lightsOn?'On':'Off'},setDisabled:on=>{$('off-btn').disabled=on},send:value=>controlPost({blackout:value,...zoneField()})});"
            "$('b-slider').onchange=e=>brightnessControl.request(parseInt(e.target.value,10)/100);"
            "$('off-btn').onclick=()=>blackoutControl.request(!blackoutOn);"
            // Settings drawer (inline, no separate page)
            "$('set-toggle').onclick=()=>{const open=$('drawer').classList.toggle('open');if(open){"
              "get('/api/firmware-info').then(d=>{var net=d.wifi&&d.wifi.transport==='station'?(' \xE2\x80\xA2 '+(d.wifi.ip||(d.wifi.hostname+'.local'))):'';$('fw-info').textContent='build '+(d.buildNumber>0?d.buildNumber:'unknown')+' \xE2\x80\xA2 '+(d.freeHeap/1024|0)+'KB free \xE2\x80\xA2 '+d.rssi+' dBm'+net}).catch(()=>{});"
            "}};"
            "const setMsg=(text,kind)=>{const m=$('set-msg');m.textContent=text;m.className='drawer-msg'+(kind?' '+kind:'')};"
            "$('rn-save').onclick=async()=>{setMsg('Saving\xE2\x80\xA6');try{const r=await post('/api/rename',{pieceName:$('rn-piece').value,hostname:$('rn-host').value});if(r.ok){setMsg('Saved. Reboot to use new hostname.','ok')}else{setMsg(r.error||'Failed','err')}}catch(e){setMsg(e.message,'err')}};"
            "$('identify').onclick=async()=>{setMsg('Identifying\xE2\x80\xA6','ok');try{await post('/api/identify',{});setTimeout(()=>setMsg(''),2200)}catch(_){setMsg('Could not reach card','err')}};"
            "$('reboot').onclick=async()=>{if(!confirm('Reboot the card?'))return;setMsg('Rebooting\xE2\x80\xA6');try{await post('/api/reboot',{})}catch(_){}};"
            // WiFi reset is shared between the settings drawer button and the
            // AP-fallback warning banner; the banner reports through showHandoff
            // (the drawer is closed in that flow), the drawer through setMsg.
            "$('change-wifi').onclick=()=>{location.href='/?wifiSetup=1&editWifi=1'};"
            "const wifiRetryBtn=$('wifi-retry-btn');"
            "if(wifiRetryBtn)wifiRetryBtn.onclick=()=>{location.href='/?wifiSetup=1&editWifi=1'};"
            "$('factory').onclick=async()=>{if(!confirm('Erase ALL settings (patterns, WiFi, names) and restart? This cannot be undone.'))return;setMsg('Erasing everything\xE2\x80\xA6');try{const r=await post('/api/factory-reset',{confirm:'RESET'});if(r&&r.ok){setMsg('All settings erased. The card is rebooting into setup mode \xE2\x80\x94 join its Lightweaver-XXXX network from a phone to set it up again.','ok')}else{setMsg((r&&r.error)||'Factory reset failed','err')}}catch(e){setMsg('Could not reach the card: '+e.message,'err')}};"
            // Apply pasted designer config (the mixed-content fallback path)
            "$('cfg-apply').onclick=async()=>{const raw=$('cfg-paste').value.trim();if(!raw){setMsg('Paste a config JSON first','err');return}let json;try{json=JSON.parse(raw)}catch(e){setMsg('Not valid JSON: '+e.message,'err');return}"
              "const cfg=json.config?json.config:json;setMsg('Applying\xE2\x80\xA6');"
              "try{const r=await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(cfg)});const j=await r.json();"
                "if(r.ok&&j.ok){setMsg('Saved on card. Rebooting to apply.','ok');setTimeout(()=>{location.reload()},2000);await post('/api/reboot',{})}"
                "else{setMsg(j.error||('HTTP '+r.status),'err')}}"
              "catch(e){setMsg('Failed: '+e.message,'err')}};"
            // Section-aware hydration. zones holds the full GET /api/zones
            // snapshot (not just zones[0] any more — see currentZone()), so a
            // Section row can be built from it and every control below can be
            // re-derived per zone on demand, from applySectionState().
            "(async()=>{try{const e=await get('/api/zones');zones=e.zones||[];const p=await get('/api/patterns');patterns=p.patterns||[];sceneControl.setConfirmed(p.currentId||'');"
              "applySectionState=()=>{clearControlError('zone-pattern');const z=currentZone();zoneCurrentId=z.patternId||'';blackoutControl.setConfirmed(!!z.blackout);"
                "if(typeof z.customHue==='number'){customHue=z.customHue;customSat=z.customSaturation;customBreathe=!!z.customBreathe;customDrift=!!z.customDrift}"
                "if(typeof z.driftHueMin==='number')driftMin=z.driftHueMin;"
                "if(typeof z.driftHueMax==='number')driftMax=z.driftHueMax;"
                "if(typeof z.brightness==='number')brightnessControl.setConfirmed(z.brightness);"
                "if(typeof z.speed==='number'){$('s-slider').value=sliderFromSpeed(z.speed);$('s-val').textContent=z.speed.toFixed(2)+'\xC3\x97'}"
                "if(typeof z.hueShift==='number'){$('h-slider').value=z.hueShift;$('h-val').textContent=z.hueShift}"
                "renderColorPanel();showColorPanel(activeIdNow()==='custom-color');"
                "$('off-btn').classList.toggle('on',!blackoutOn);renderPat()"
              "};"
              "renderSections();applySectionState()"
            "}catch(e){}})();"
            // Streaming-state poll. Cheap 1Hz GET on /api/status — well under
            // anything that would compete with the 30fps Art-Net frames the
            // card is also processing. When streaming flips on, dim the pattern
            // grid and show the source banner; when it flips off, fade banner.
            "let _streamWasOn=false;let _streamFadeT=null;"
            "const srcLabel=k=>k==='artnet'?'Madrix / Art-Net':k==='wled-realtime'?'designer live preview':'external source';"
            "const applyStream=s=>{const on=!!(s&&s.streaming);const bn=$('stream-banner');const gr=$('grid');"
              "if(on){"
                "$('stream-src').textContent=srcLabel(s.frameSource);"
                "if(_streamFadeT){clearTimeout(_streamFadeT);_streamFadeT=null}"
                "bn.classList.remove('fading');bn.classList.add('on');"
                "gr.classList.add('streaming');_streamWasOn=true"
              "}else if(_streamWasOn){"
                "bn.classList.add('fading');gr.classList.remove('streaming');"
                "if(_streamFadeT)clearTimeout(_streamFadeT);"
                "_streamFadeT=setTimeout(()=>{bn.classList.remove('on');bn.classList.remove('fading');_streamFadeT=null},400);"
                "_streamWasOn=false"
              "}};"
            "$('stream-cancel').onclick=async()=>{try{await post('/api/control',{cancelStream:true});applyStream({streaming:false})}catch(_){}};"
            // The same 1Hz status poll also clears the AP-fallback WiFi warning
            // banner if the background rejoin succeeds while the page is open.
            "const pollStream=async()=>{try{const s=await get('/api/status');applyStream(s);const ww=$('wifi-warn');if(ww&&s.wifi&&s.wifi.transport==='station')ww.remove()}catch(_){}};"
            "pollStream();setInterval(pollStream,1000);"
            "</script></body></html>");

  server.send(200, "text/html", page);
}

void handleAdvancedRoot() {
  sendCors();
  RuntimeConfig& cfg = *runtimeConfigPtr;
  bool stationActive = cfg.activeTransport == WIFI_TRANSPORT_STATION;
  bool wifiConfigured = cfg.wifi.ssid.length() > 0;
  bool projectReady = cfg.configValid && cfg.knownGoodProject;
  bool needsWifiSetup = server.hasArg("wifiSetup") || !wifiConfigured || (!stationActive && !projectReady);
  bool needsCommissioning = !projectReady && !needsWifiSetup;
  bool factoryBlank = cfg.runtimePhase == ProvisioningPhase::Factory;
  const bool editWifi = server.hasArg("editWifi");
  const auto wifiPhase = cfg.wifiRuntime.connectivity.phase;
  const bool connectedWifi = wifiConfigured && stationActive &&
      wifiPhase == lightweaver::ConnectivityPhase::Station &&
      WiFi.status() == WL_CONNECTED && WiFi.localIP() != IPAddress(0, 0, 0, 0) &&
      WiFi.SSID() == cfg.wifi.ssid;
  if (needsWifiSetup) server.sendHeader("Cache-Control", "no-store");

  String page;
  page.reserve(8192);
  page += F("<!doctype html><html><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no'>"
            "<title>Lightweaver Card</title>"
            "<style>"
            "*{box-sizing:border-box;touch-action:manipulation}"
            "body{font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;margin:0;background:#0a0a0a;color:#f4ede0;line-height:1.5;-webkit-font-smoothing:antialiased}"
            ".wrap{max-width:520px;margin:0 auto;padding:28px 20px 80px}"
            ".head{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:28px}"
            "h1{font-size:22px;font-weight:500;letter-spacing:0.5px;margin:0}"
            ".piece{color:#9a8d75;font-size:13px;font-family:ui-monospace,SF Mono,monospace}"
            ".card-origin{display:inline-flex;border:1px solid #5a452d;border-radius:999px;padding:5px 9px;margin:-16px 0 18px;color:#c89b5c;font-size:10px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase}"
            ".card{background:#141414;border:1px solid #262626;border-radius:14px;padding:20px;margin-bottom:14px}"
            ".card h2{font-size:11px;font-weight:600;letter-spacing:1.2px;text-transform:uppercase;color:#9a8d75;margin:0 0 16px}"
            ".now{display:flex;align-items:center;gap:14px;margin-bottom:18px}"
            ".now .pat{font-size:18px;font-weight:500}"
            ".now .mode{font-size:12px;color:#9a8d75;text-transform:uppercase;letter-spacing:0.8px;margin-top:2px}"
            ".preview{height:8px;border-radius:4px;background:linear-gradient(90deg,#c89b5c,#7a4a2a,#c89b5c);background-size:200% 100%;animation:flow 4s linear infinite;margin-bottom:18px}"
            "@keyframes flow{0%{background-position:0 0}100%{background-position:200% 0}}"
            ".slider{margin:14px 0}"
            ".slider label{display:flex;justify-content:space-between;font-size:12px;letter-spacing:0.5px;text-transform:uppercase;color:#9a8d75;margin-bottom:6px}"
            ".slider label .val{color:#c89b5c;font-family:ui-monospace,SF Mono,monospace}"
            "input[type=range]{width:100%;-webkit-appearance:none;height:6px;border-radius:3px;background:#262626;outline:none}"
            "input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:22px;height:22px;border-radius:50%;background:#c89b5c;cursor:pointer;border:0}"
            "input[type=range]::-moz-range-thumb{width:22px;height:22px;border-radius:50%;background:#c89b5c;cursor:pointer;border:0}"
            ".row{display:flex;gap:10px;margin-top:12px}"
            ".row button{flex:1}"
            "button{background:#262626;color:#f4ede0;border:0;border-radius:10px;padding:14px;font-size:15px;font-weight:500;cursor:pointer;font-family:inherit;-webkit-tap-highlight-color:transparent}"
            "button:active{background:#333}"
            "button.primary{background:#c89b5c;color:#0a0a0a}"
            "button.primary:active{background:#b08749}"
            "button.danger{background:#3a1f1f;color:#e07856}"
            "button.ghost{background:transparent;border:1px solid #333}"
            "button.studio-edit{background:#c89b5c;color:#0a0a0a;border:0;border-radius:999px;padding:10px 13px;font-size:12px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;white-space:nowrap}"
            "button:disabled{opacity:0.4;cursor:not-allowed}"
            ".grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}"
            ".pat-btn{display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px;text-align:center}"
            ".pat-btn.active{background:#c89b5c;color:#0a0a0a}"
            ".pat-btn .name{font-size:14px;font-weight:500}"
            ".pat-btn .swatch{width:100%;height:6px;border-radius:3px;background:#666}"
            ".pat-btn.active .swatch{background:rgba(10,10,10,0.3)}"
            "details{background:#141414;border:1px solid #262626;border-radius:14px;padding:0;margin-bottom:14px}"
            "details summary{padding:18px 20px;cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;font-size:14px;color:#9a8d75;font-weight:500;letter-spacing:0.5px}"
            "details summary::-webkit-details-marker{display:none}"
            "details summary::after{content:'+';font-size:18px;color:#9a8d75}"
            "details[open] summary::after{content:'−'}"
            "details .body{padding:0 20px 20px}"
            "label.field{display:block;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#9a8d75;margin:14px 0 6px}"
            "input[type=text],input[type=password],select{width:100%;background:#0a0a0a;color:#f4ede0;border:1px solid #333;border-radius:8px;padding:12px;font-size:16px;font-family:inherit}"
            "input[type=text]:focus,input[type=password]:focus,select:focus{outline:none;border-color:#c89b5c}"
            ".note{font-size:13px;color:#9a8d75;margin-top:12px;line-height:1.5}"
            ".ok{color:#7fb069}"
            ".err{color:#e07856}"
            ".handoff{background:#141414;border:1px solid #c89b5c;border-radius:14px;padding:16px 18px;color:#f4ede0;font-size:14px;line-height:1.45;margin-bottom:14px}"
            ".handoff.ok{border-color:#7fb069;color:#7fb069}.handoff.err{border-color:#e07856;color:#e07856}"
            ".link{display:block;text-align:center;color:#c89b5c;text-decoration:none;font-size:14px;padding:18px;margin-top:8px;border:1px solid #c89b5c;border-radius:10px}"
            ".link[hidden]{display:none}"
            ".link:active{background:rgba(200,155,92,0.1)}"
            ".foot{text-align:center;color:#5a5247;font-size:11px;margin-top:32px;font-family:ui-monospace,SF Mono,monospace}"
            ".bridge-utility{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px;color:#c9b99f;font-size:14px;line-height:1.55;text-align:center}"
            ".bridge-utility[hidden]{display:none}"
            "body.bridge-utility-mode{overflow:hidden}"
            ".setup-mode .wrap{max-width:520px;padding:max(12px,env(safe-area-inset-top)) max(14px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left))}"
            ".setup-mode .head{margin-bottom:10px}"
            ".setup-mode .card{padding:14px;border-radius:10px;margin-bottom:0}"
            ".setup-mode .card h2{margin-bottom:5px}"
            ".setup-mode label.field{margin:8px 0 4px}"
            ".setup-mode input[type=text],.setup-mode input[type=password],.setup-mode select{height:44px;padding:8px 11px;font-size:16px}"
            ".setup-mode button{min-height:44px;padding:10px 12px}"
            ".setup-network{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:end}"
            ".setup-network #rescan{min-width:84px}"
            ".saved-network-action{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px}"
            ".saved-network-action .note{margin:0}"
            ".wifi-summary{margin:0 0 10px;overflow-wrap:anywhere}"
            ".setup-mode #wifi-editor{margin-top:10px}"
            ".setup-mode [hidden]{display:none!important}"
            ".wifi-change{display:inline-flex;align-items:center;min-height:44px;color:#c89b5c}"
            ".wifi-busy::before{content:'';display:inline-block;width:.65em;height:.65em;margin-right:.5em;border:1px solid currentColor;border-right-color:transparent;border-radius:50%;animation:wifi-spin 1s linear infinite}"
            "@keyframes wifi-spin{to{transform:rotate(360deg)}}"
            "@media(prefers-reduced-motion:reduce){.wifi-busy::before{animation:none}}"
            ".setup-password{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}"
            ".setup-password #toggle-password{min-width:64px}"
            ".setup-options{background:transparent;border:0;border-radius:0;margin:4px 0 0}"
            ".setup-options summary{min-height:44px;padding:8px 0 4px;font-size:12px;color:#9a8d75}"
            ".setup-options .body{padding:0}"
            ".setup-mode .join-row{margin-top:10px}"
            ".setup-mode .join-row button{flex:none;min-width:188px}"
            ".setup-mode .foot{margin-top:14px}"
            "@media(max-width:300px){.setup-network{grid-template-columns:1fr}.setup-network #rescan{width:100%}}"
            "</style></head><body class='");
  page += needsWifiSetup ? F("setup-mode") : F("control-mode");
  page += F("'><div class='wrap'>");

  page += F("<div class='head'><h1>Lightweaver</h1>");
  if (projectReady) {
    page += F("<span class='piece' id='piece-name'>");
    page += escapeHtml(cfg.pieceName);
    page += F("</span>");
  }
  page += F("</div><div class='card-origin'>On this Lightweaver card</div>");

  if (needsWifiSetup) {
    // The router association is observed on this boot before showing it on first paint.
    page += F("<div class='card' id='wifi-summary'");
    if (!wifiConfigured) page += F(" hidden");
    page += F("><h2>Wi&#8209;Fi</h2><p class='note wifi-summary");
    if (connectedWifi) page += F(" ok");
    page += F("' id='reuse-status' role='status' aria-live='polite'>");
    if (connectedWifi) {
      page += F("Connected to ");
      page += escapeHtml(cfg.wifi.ssid);
    } else {
      page += F("Checking Wi&#8209;Fi status…");
    }
    page += F("</p><span id='saved-ssid' hidden>");
    page += escapeHtml(cfg.wifi.ssid);
    page += F("</span><div class='saved-network-action'>"
              "<button class='primary' id='reuse-wifi' type='button' hidden>Use saved network</button>"
              "<button class='ghost' id='wifi-status-retry' type='button' hidden>Check again</button>");
    if (!editWifi) {
      page += F("<a class='wifi-change' id='wifi-change' href='/?wifiSetup=1&amp;editWifi=1'>Change network</a>");
    }
    page += F("</div></div><div class='card' id='wifi-editor'");
    if (wifiConfigured && !editWifi) page += F(" hidden");
    page += wifiConfigured && editWifi ? F("><h2>Change network</h2>") : F("><h2>Join Wi&#8209;Fi</h2>");
    page += F("<label class='field' for='ssid'>Network</label>"
              "<p class='note'>2.4 GHz only. Choose a nearby network or enter a hidden name under More options.</p>"
              "<div class='setup-network'>"
                "<select id='ssid'><option value=''>Find nearby networks</option></select>"
                "<button class='ghost' id='rescan' type='button'>Scan</button>"
              "</div>"
              "<label class='field' for='pw'>Password</label>"
              "<div class='setup-password'><input type='password' id='pw' autocomplete='off'>"
                "<button class='ghost' id='toggle-password' type='button' aria-controls='pw' aria-pressed='false' aria-label='Show password'>Show</button></div>"
              "<details class='setup-options' id='setup-more'>"
                "<summary>More options</summary><div class='body'>"
                  "<label class='field' for='ssid-manual'>Hidden network name (optional)</label>"
                  "<input type='text' id='ssid-manual' autocomplete='off' placeholder='Type a network name if it is not listed'>"
                  "<label class='field'><input type='checkbox' id='clear-password'> This network has no password</label>"
                  "<label class='field' for='hn'>Hostname</label>"
                  "<input type='text' id='hn' value='");
    page += escapeHtml(cfg.wifi.hostname.length() ? cfg.wifi.hostname : String("lightweaver"));
    page += F("'>"
                "</div>"
              "</details>"
              "<div class='row join-row'><button class='primary' id='join' type='button'>Save and join Wi&#8209;Fi</button></div>"
              "<p class='note' id='msg' role='status' aria-live='polite'></p>"
              "</div>");
  } else if (needsCommissioning) {
    page += F("<div class='card'><h2>Connected to gallery WiFi</h2>"
              "<p><strong>");
    page += factoryBlank ? F("No project loaded") : F("Project needs recovery/verification");
    page += F("</strong></p>"
              "<p class='note'><strong>Next:</strong> Reconnect this computer to <strong>");
    page += escapeHtml(cfg.wifi.ssid.length() ? cfg.wifi.ssid : String("gallery"));
    page += F("</strong> Wi&#8209;Fi.</p>"
              "<p class='note'>Return to the Lightweaver Studio tab that is already open. Leave this card page open until you are back in Studio.</p>"
              "<a class='link' id='commissioning-studio-link' hidden href='");
    page += escapeHtml(factoryBlank ? studioSetupUrl(cfg) : studioBridgeUrl(cfg));
    page += F("' target='_blank' onclick=\"return lwOpenStudio(event,this.href)\">Continue in Lightweaver Studio \xE2\x86\x92</a></div>");
  } else {
    // Live control surface
    page += F("<div class='card'>"
              "<div class='now'>"
                "<div style='flex:1'>"
                  "<div class='pat' id='now-name'>—</div>"
                  "<div class='mode' id='now-mode'>—</div>"
                "</div>"
                "<button class='studio-edit' id='edit-studio' type='button'>Edit in Studio</button>"
              "</div>"
              "<div class='preview' id='preview'></div>"
              "<div class='slider'>"
                "<label>Brightness <span class='val' id='b-val'>—</span></label>"
                "<input type='range' min='2' max='100' value='100' id='brightness'>"
              "</div>"
              "<div class='slider'>"
                "<label>Speed <span class='val' id='s-val'>—</span></label>"
                "<input type='range' min='25' max='400' value='100' id='speed'>"
              "</div>"
              "<div class='slider'>"
                "<label>Hue shift <span class='val' id='h-val'>—</span></label>"
                "<input type='range' min='-128' max='128' value='0' id='hue'>"
              "</div>"
              "<div class='row'>"
                "<button id='prev'>← Prev</button>"
                "<button id='blackout'>Blackout</button>"
                "<button id='next'>Next →</button>"
              "</div>"
              "</div>");

    page += F("<div class='card'><h2>Pattern bank</h2>"
              // Shown while Art-Net / WLED-realtime frames are driving the card:
              // pattern taps would return 200 but produce no visible change, so
              // the grid is disabled and the source named (same wording as the
              // customer page's stream banner).
              "<p class='note' id='stream-note' style='display:none'>Streaming from <b id='stream-src'>external source</b> \xE2\x80\x94 pattern buttons are paused. "
                "<button class='ghost' id='stream-cancel' type='button' style='margin-left:8px;padding:6px 12px;font-size:12px'>Cancel stream</button></p>"
              // Rollback status line: filled in when a pattern POST fails; the
              // highlighted tile is already rolled back to the confirmed one.
              "<p class='note err' id='pat-msg' style='display:none' role='status' aria-live='polite'><span id='pat-msg-text'></span> "
                "<button class='ghost' id='pat-retry' type='button' style='margin-left:8px;padding:6px 12px;font-size:12px'>Retry</button></p>"
              "<div class='grid' id='pat-grid'></div>"
              "</div>"
              "<style>"
              ".sw-aurora{background:linear-gradient(90deg,#0a3a4a,#2a8a9a,#4ac0d0,#2a8a9a,#0a3a4a)}"
              ".sw-plasma{background:linear-gradient(135deg,#7400b8,#5390d9,#06d6a0,#9bf6ff,#7400b8)}"
              ".sw-fire{background:linear-gradient(0deg,#330000,#cc2200,#ff6600,#ffcc00,#fff)}"
              ".sw-ocean{background:linear-gradient(180deg,#fff,#7aecff,#0077b6,#03045e)}"
              ".sw-ripple{background:radial-gradient(circle,#fff 0%,#00ccff 20%,#0033aa 50%,#000022 80%)}"
              ".sw-lava{background:radial-gradient(ellipse at 30% 70%,#ff4400 0%,#cc0000 30%,#220000 100%)}"
              ".sw-ember{background:linear-gradient(90deg,#2a0800,#8a2008,#d04a18,#8a2008,#2a0800)}"
              ".sw-rainbow{background:linear-gradient(90deg,#e74c3c,#f39c12,#f1c40f,#27ae60,#3498db,#9b59b6,#e74c3c)}"
              ".sw-sparkle{background:radial-gradient(circle at 20% 50%,#fff 0%,transparent 8%),radial-gradient(circle at 70% 30%,#fff 0%,transparent 7%),#080820}"
              ".sw-breathe{background:linear-gradient(90deg,#3a2a18,#8a6a3a,#c89b5c,#8a6a3a,#3a2a18)}"
              ".sw-warm-fade{background:linear-gradient(90deg,#e8bf70,#e39a59,#c85e43,#dc854f)}"
              ".sw-meteor{background:linear-gradient(90deg,#000010,#000030 40%,#8888ff 80%,#fff)}"
              ".sw-chase{background:linear-gradient(90deg,#050510 0%,#4cc9f0 50%,#fff 51%,#050510 100%)}"
              ".sw-scanner{background:linear-gradient(90deg,#000,#c89b5c 50%,#000)}"
              ".sw-candle{background:radial-gradient(ellipse at 50% 80%,#fff 0%,#ffee88 10%,#ff7700 40%,#220000 100%)}"
              ".sw-lightning{background:linear-gradient(90deg,#050515,#7070ff,#fff,#7070ff,#050515)}"
              ".sw-neon{background:linear-gradient(90deg,#ff00aa 0 33%,#00ffcc 33% 66%,#ffff00 66%)}"
              ".sw-matrix{background:linear-gradient(180deg,#fff,#00ff41 15%,#003b00 60%,#000)}"
              ".sw-heartbeat{background:radial-gradient(ellipse,#ff0022 0%,#880011 50%,#110003 100%)}"
              ".sw-stained{background:conic-gradient(#ff2200,#ffaa00,#00dd44,#0066ff,#cc00ff,#ff2200)}"
              ".sw-confetti{background:radial-gradient(circle at 20% 30%,#ff0066 0%,transparent 8%),radial-gradient(circle at 70% 60%,#00ff88 0%,transparent 6%),#080808}"
              ".sw-warp{background:radial-gradient(circle,#fff 0%,#8888ff 10%,#000022 50%,#000)}"
              ".sw-pulse-ring{background:radial-gradient(circle,#fff 0%,#ff00ff 18%,#110022 62%,#000)}"
              ".sw-blocks{background:linear-gradient(90deg,#ff0066 0 20%,#ffcc00 20% 40%,#00cc66 40% 60%,#0099ff 60% 80%,#6633ff 80%)}"
              ".sw-bloom{background:radial-gradient(circle,#ffd6f0 0%,#ff5ab3 24%,#46102e 62%,#09030b 100%)}"
              ".sw-calm{background:linear-gradient(120deg,#071923,#14515c,#1f8076,#071923)}"
              ".sw-drift{background:linear-gradient(90deg,#7fc7ff,#d9a8ff,#ffc2d6,#ffe7a8,#7fc7ff)}"
              ".sw-sunset{background:linear-gradient(90deg,#2a0830,#8a2050,#d04a18,#f1c40f,#d04a18,#8a2050,#2a0830)}"
              ".sw-twinkle{background:linear-gradient(180deg,#3a2c1a,#1a1208)}"
              ".sw-wave{background:linear-gradient(90deg,#1a1a4a,#5c5cc8,#9b9be0,#5c5cc8,#1a1a4a)}"
              ".sw-warm-white{background:linear-gradient(90deg,#3a2c1a,#c89b5c,#f4ede0,#c89b5c,#3a2c1a)}"
              ".sw-cool-white{background:linear-gradient(90deg,#1a2a3a,#5c8ac8,#e0edf4,#5c8ac8,#1a2a3a)}"
              ".sw-photo-white{background:linear-gradient(90deg,#3a3328,#c8b89c,#f4ede0,#c8b89c,#3a3328)}"
              "</style>");

    page += F("<div class='card' id='wiring-safety-card'><h2>Wiring safety</h2>"
              "<p class='note' id='wiring-safe-status'>Checking the working setup…</p>"
              "<div class='row'><button class='primary' id='restore-wiring'>Restore working setup</button><button id='find-wire'>Find my LED wire</button></div>"
              "<p class='note'>Restore cancels an unconfirmed wiring change. Wire finder tests one approved LED port at a time.</p>"
              "</div>");

    page += F("<details><summary>Settings</summary><div class='body'>"
              "<label class='field'>Piece name</label>"
              "<input type='text' id='rn-piece' value='");
    page += escapeHtml(cfg.pieceName);
    page += F("'>"
              "<label class='field'>Hostname</label>"
              "<input type='text' id='rn-host' value='");
    page += escapeHtml(cfg.activeHostname.length() ? cfg.activeHostname : cfg.wifi.hostname);
    page += F("'><p class='note'>Reachable at <strong>&lt;hostname&gt;.local</strong> after reboot.</p>"
              "<div class='row'><button class='primary' id='rn-save'>Save names</button></div>"
              "<div class='row'><button id='identify'>Find this card</button><span class='note' style='margin:0'>Flashes 3 times</span></div>"
              "<div class='row'><button id='reboot'>Reboot</button><button class='ghost' id='change-wifi'>Change network</button></div>"
              "<p class='note' style='font-size:11px;color:#5a5247'>Reset WiFi only keeps your piece name and patterns. The card will reboot into setup mode \xE2\x80\x94 join its <strong>Lightweaver-XXXX</strong> WiFi from a phone to enter new credentials.</p>"
              "<details style='margin-top:14px;border:1px solid #3a2c1a;border-radius:8px;padding:12px;background:rgba(58,44,26,0.2)'>"
                "<summary style='cursor:pointer;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#e07856'>Dangerous \xE2\x80\x94 erase everything</summary>"
                "<p class='note' style='margin-top:10px'>Erases <strong>all</strong> stored settings: WiFi, piece name, hostname, any custom patterns. Card returns to factory defaults. Only use this if the card is in an unknown state. <strong>Cannot be undone.</strong></p>"
                "<p class='note'>To proceed, type <code style='background:#0a0a0a;padding:2px 6px;border-radius:4px;font-family:ui-monospace,monospace'>RESET</code> below:</p>"
                "<input type='text' id='factory-confirm' placeholder='Type RESET to confirm' style='width:100%;background:#0a0a0a;border:1px solid #3a2c1a;color:#f4ede0;padding:10px;border-radius:6px;margin-bottom:10px'>"
                "<div class='row'><button class='danger' id='factory'>Erase all settings</button></div>"
              "</details>"
              "<p class='note' id='set-msg'></p>"
              "<p class='note' style='margin-top:18px;border-top:1px solid #262626;padding-top:14px'>"
                "<span id='fw-info' style='font-family:ui-monospace,SF Mono,monospace;font-size:11px;color:#5a5247'>—</span>"
              "</p>"
              "</div></details>");

    page += F("<a class='link' id='studio-link' href='");
    page += escapeHtml(studioBridgeUrl(cfg));  // hostname/IP are user-settable; keep them inside the quoted attribute
    page += F("' target='_blank' onclick=\"return lwOpenStudio(event,this.href)\">Open Lightweaver Studio \xE2\x86\x92</a>");
  }

  page += F("<div class='foot' id='foot'>");
  page += escapeHtml(stationActive ? cfg.activeHostname + ".local" : cfg.activeIp);
  page += F(" &middot; firmware build ");
  page += String(LW_BUILD_NUMBER);
  page += F("</div></div>"
            "<p class='bridge-utility' id='bridge-utility' hidden role='status' aria-live='polite'>Keep this card window open while using Studio.</p>");

  // Script
  page += F("<script>"
            "const $=id=>document.getElementById(id);"
            "const request=async(p,options={},timeoutMs=5000)=>{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMs);try{const r=await fetch(p,{...options,cache:'no-store',signal:controller.signal});const j=await r.json();if(!r.ok||j.ok===false)throw new Error(j.error||('HTTP '+r.status));return j}catch(e){if(controller.signal.aborted)throw new Error('The card did not answer in time. Check the connection and retry.');throw e}finally{clearTimeout(timer)}};"
            "const post=(p,b,timeoutMs)=>request(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})},timeoutMs);"
            "const get=(p,timeoutMs)=>request(p,{},timeoutMs);");
  page += studioOpenScript();
  page += studioBridgeScript();
  page += F(
            "const commissioningStudioLink=$('commissioning-studio-link');if(commissioningStudioLink){try{const targetHost=lwLocalCardHost(new URL(commissioningStudioLink.href).searchParams.get('cardHost'));const pageHost=lwLocalCardHost(location.hostname||location.host);if(pageHost===targetHost&&targetHost.match(/^\\d{1,3}(?:\\.\\d{1,3}){3}$/))commissioningStudioLink.hidden=false}catch(_){}};"
            "const showHandoff=(text,kind)=>{let el=$('handoff');if(!el){el=document.createElement('div');el.id='handoff';document.querySelector('.wrap').prepend(el)}el.className='handoff '+(kind||'');el.textContent=text};"
            "const b64urlDecode=s=>{s=(s||'').replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';const bin=atob(s);const bytes=[];for(let i=0;i<bin.length;i++)bytes.push('%'+bin.charCodeAt(i).toString(16).padStart(2,'0'));return decodeURIComponent(bytes.join(''))};"
            "let hashInstallTail=Promise.resolve(),hashInstallGeneration=0;const hashInstallFlights=new Map();"
            "const installFromHash=()=>{try{const generation=++hashInstallGeneration;const sourceHash=location.hash||'';const hash=sourceHash.replace(/^#/,'');if(!hash)return Promise.resolve();const params=new URLSearchParams(hash);const payload=params.get('lwconfig');if(!payload)return Promise.resolve();const existing=hashInstallFlights.get(payload);if(existing){existing.generation=generation;return existing.promise}const entry={generation,promise:null};const job=hashInstallTail.then(async()=>{if(entry.generation!==hashInstallGeneration)return;try{showHandoff('Saving Studio package to this card...');const json=b64urlDecode(payload);const r=await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:json});const j=await r.json().catch(()=>({}));if(!r.ok||j.ok===false){showHandoff(j.error||'Could not save Studio package.','err');return}const currentParams=new URLSearchParams((location.hash||'').replace(/^#/,''));const current=currentParams.get('lwconfig')===payload;if(current)history.replaceState(null,'',location.pathname+location.search);if(j.state==='staged'){showHandoff('New wiring is staged. Return to Studio to run the safe physical test. Your working setup is unchanged.','ok');return}showHandoff('Saved on the card.','ok');if(current&&j.requiresReboot===true&&currentParams.get('reboot')==='1')setTimeout(()=>post('/api/reboot',{}),300)}catch(e){showHandoff(e.message||'Could not read Studio package.','err')}});entry.promise=job;hashInstallFlights.set(payload,entry);hashInstallTail=job.finally(()=>{if(hashInstallFlights.get(payload)===entry)hashInstallFlights.delete(payload)});return job}catch(e){showHandoff(e.message||'Could not read Studio package.','err');return Promise.resolve()}};"
            "window.addEventListener('hashchange',installFromHash);installFromHash();");

  if (needsWifiSetup) {
    // /api/wifi/scan answers {scanning:true} while the async scan is still
    // running, so a single fetch lands on "No networks found" forever. Poll
    // until scanning:false (capped at ~30s), show a Scanning placeholder
    // meanwhile, and offer Rescan + a manual SSID field for hidden networks.
    page += F("const setupPageCardId='");
    page += runtimeCardId();  // Fixed MAC-derived lw-hex identity.
    page += F("',setupPageBootId='");
    page += runtimeBootId();  // Fixed boot-hex identity.
    page += F("';"
              "const passwordToggle=$('toggle-password');passwordToggle.onclick=()=>{const pw=$('pw'),show=pw.type==='password';pw.type=show?'text':'password';passwordToggle.textContent=show?'Hide':'Show';passwordToggle.setAttribute('aria-pressed',String(show));passwordToggle.setAttribute('aria-label',show?'Hide password':'Show password')};"
              "const setScanPlaceholder=text=>{const sel=$('ssid');sel.innerHTML='';const o=document.createElement('option');o.value='';o.textContent=text;sel.appendChild(o)};"
              "const renderNets=nets=>{const sel=$('ssid');sel.innerHTML='';nets.forEach(n=>{const o=document.createElement('option');o.value=n.ssid;const signal=n.rssi>=-60?'Strong':n.rssi>=-75?'Fair':'Weak';o.textContent=n.ssid+' — '+signal+' signal, '+(n.secure?'Password':'Open');sel.appendChild(o)});const saved=$('saved-ssid');if(saved&&nets.some(n=>n.ssid===saved.textContent))sel.value=saved.textContent;if(!nets.length){setScanPlaceholder('No networks found — rescan or type the name below');$('setup-more').open=true}};"
              "let scanPolls=0,scanTimer=null,scanToken=0;"
              "let scanRefresh=false;"
              "const pollScan=async token=>{if(token!==scanToken)return;scanTimer=null;try{const d=await get('/api/wifi/scan'+(scanRefresh?'?refresh=1':''));if(token!==scanToken)return;scanRefresh=false;if(d.scanning){if(scanPolls++<30){scanTimer=setTimeout(()=>pollScan(token),1500)}else{renderNets([])}return}renderNets(d.networks||[])}catch(_){if(token!==scanToken)return;scanRefresh=false;if(scanPolls++<30){scanTimer=setTimeout(()=>pollScan(token),1500)}else{renderNets([])}}};"
              "const startScan=(refresh)=>{$('rescan').textContent='Rescan';const token=++scanToken;scanPolls=0;scanRefresh=!!refresh;if(scanTimer){clearTimeout(scanTimer);scanTimer=null}setScanPlaceholder('Scanning…');pollScan(token)};"
              "$('rescan').onclick=()=>startScan(scanToken!==0);"
              "$('ssid').onpointerdown=()=>{if(!scanToken)startScan(false)};"
              "$('ssid').onkeydown=e=>{if(!scanToken&&['ArrowDown',' ','Enter'].includes(e.key))startScan(false)};"
              "if(!$('saved-ssid')?.textContent)startScan(false);"
              "const wifiFailureText=w=>{switch(w.failureReason){case'no_compatible_access_point':return'No compatible access point found. Check the network name, signal, and router security settings.';case'authentication_failed':return'Authentication failed. Check the password and router security settings.';case'handshake_incomplete':return'The WiFi security handshake did not finish. Check signal and router security settings.';case'no_ip_address':return'The card reached the router, but did not receive an IP address. Check the router DHCP settings.';case'station_restart_unconfirmed':return'The card could not restart its WiFi radio. Try again or reboot the card.';case'connection_timed_out':return'The card could not join before the timeout. Check the network name, signal, and password.';case'connection_failed':return'The WiFi driver reported a connection failure. Check the network and router settings.';case'station_connection_lost':return'The connection to the router was lost.';default:return w.lastError||''}};"
              "let wifiJoinPollToken=0,wifiJoinTimer=null,wifiJoinFlight=null,wifiJoinTarget=null,wifiJoinVisibilityEpoch=0,wifiJoinBootstrapPending=true,wifiJoinBootstrapErrors=0,wifiSubmitting=false;"
              "const wifiNotice=(element,text,kind='')=>{element.textContent=text;element.className='note'+(element.id==='reuse-status'?' wifi-summary':'')+(kind?' '+kind:'')};"
              "const savedWifiNotice=()=>$('reuse-status');"
              "const hasSavedWifi=w=>w.configured===true&&typeof w.ssid==='string'&&w.ssid.length>0;"
              "const stationWifi=w=>w.transition==='station'&&w.transport==='station'&&hasStationAddress(w);"
              "const disconnectedWifi=w=>w.transport==='ap'&&w.apActive===true&&['setup-ap','recovery-ap'].includes(w.transition);"
              "const showWifiState=(w,retry=false)=>{const saved=$('saved-ssid'),reuse=$('reuse-wifi');if(w&&hasSavedWifi(w)){$('wifi-summary').hidden=false;saved.textContent=w.ssid}reuse.hidden=!(w&&hasSavedWifi(w)&&disconnectedWifi(w));$('wifi-status-retry').hidden=!retry;"
              "if(!w)return;const m=savedWifiNotice(),failure=wifiFailureText(w);"
              "if(stationWifi(w)&&hasSavedWifi(w))wifiNotice(m,'Connected to '+w.ssid,'ok');"
              "else if(disconnectedWifi(w)&&hasSavedWifi(w))wifiNotice(m,(failure?failure+' ':'')+'Disconnected from '+w.ssid,failure?'err':'');"
              "else if(hasSavedWifi(w))wifiNotice(m,(failure?failure+' ':'')+(['joining','reconnecting'].includes(w.transition)?'Connecting to '+w.ssid+'…':'Checking Wi-Fi status…'),failure?'err':'');"
              "};"
              "const readWifiStatus=()=>{const flight=get('/api/status',5000).finally(()=>{if(wifiJoinFlight===flight)wifiJoinFlight=null});wifiJoinFlight=flight;return flight};"
              "const wifiGeneration=value=>Number.isInteger(value)&&value>=0&&value<=4294967295;"
              "const wifiSetupPhases=['setup-ap','joining','reconnecting','recovery-ap','handoff-ready','handoff-abandoned','station'];"
              "const checkedWifiStatus=s=>{if(!s||s.cardId!==setupPageCardId||s.bootId!==setupPageBootId)throw new Error('This setup page is stale. Reopen it for this card.');const w=s.wifi;if(!w||!wifiGeneration(w.handoffGeneration)||!wifiSetupPhases.includes(w.transition)||!['ap','station'].includes(w.transport))throw new Error('The card did not report its WiFi setup state.');return w};"
              "const hasStationAddress=w=>typeof w.stationIp==='string'&&w.stationIp!=='0.0.0.0'&&w.stationIp.split('.').length===4&&w.stationIp.split('.').every(n=>n!==''&&Number.isInteger(Number(n))&&Number(n)>=0&&Number(n)<=255);"
              "const wifiStatusAfterClick=async token=>{if(wifiJoinFlight)await wifiJoinFlight.catch(()=>{});for(let attempt=0;attempt<3&&token===wifiJoinPollToken;attempt++){try{return await readWifiStatus()}catch(e){if(attempt===2)throw e;await new Promise(resolve=>setTimeout(resolve,750*(attempt+1)))}}};"
              "const wifiIntentSignature=(payload,ssid)=>{const data=JSON.stringify([ssid,payload.reuseSaved===true,payload.password??null,payload.hostname??null,payload.clearPassword===true]);let a=2166136261,b=2246822519;for(let i=0;i<data.length;i++){const c=data.charCodeAt(i);a=Math.imul(a^c,16777619);b=Math.imul(b+c,3266489917)}return data.length+':'+(a>>>0)+':'+(b>>>0)};"
              "const clearWifiJoinTimer=()=>{if(wifiJoinTimer!==null){clearTimeout(wifiJoinTimer);wifiJoinTimer=null}};"
              "const stopWifiJoinPoll=()=>{++wifiJoinPollToken;clearWifiJoinTimer();wifiJoinTarget=null};"
              "const scheduleWifiJoinPoll=(delay,token)=>{if(token!==wifiJoinPollToken||!wifiJoinTarget||document.hidden)return;clearWifiJoinTimer();wifiJoinTimer=setTimeout(()=>pollWifiJoin(token),delay)};"
              "const scheduleWifiJoinBootstrap=delay=>{if(!wifiJoinBootstrapPending||document.hidden)return;clearWifiJoinTimer();wifiJoinTimer=setTimeout(()=>{wifiJoinTimer=null;observeExistingWifiJoin()},delay)};"
              "const pollWifiJoin=async token=>{wifiJoinTimer=null;if(token!==wifiJoinPollToken||!wifiJoinTarget||document.hidden)return;"
              "if(wifiJoinFlight){scheduleWifiJoinPoll(750,token);return}const target=wifiJoinTarget,epoch=wifiJoinVisibilityEpoch,m=target.notice;"
              "let s;try{s=await readWifiStatus();if(!s||typeof s!=='object')throw new Error('invalid status')}catch(_){if(token===wifiJoinPollToken&&target===wifiJoinTarget&&!document.hidden&&epoch===wifiJoinVisibilityEpoch){target.errors++;target.readyReads=0;showWifiState(null);wifiNotice(savedWifiNotice(),'Card connection interrupted. Checking again…','err');if(m!==savedWifiNotice())wifiNotice(m,'Card connection interrupted. Checking again…','err');scheduleWifiJoinPoll(Math.min(30000,5000*Math.pow(2,Math.min(target.errors-1,3))),token)}return}"
              "if(token!==wifiJoinPollToken||target!==wifiJoinTarget||document.hidden||epoch!==wifiJoinVisibilityEpoch)return;target.errors=0;const w=s&&s.wifi||{};"
              "if(s.cardId!==target.cardId||s.bootId!==target.bootId){showWifiState(null,true);wifiNotice(savedWifiNotice(),'This setup page is stale. Reopen it for this card.','err');if(m!==savedWifiNotice())wifiNotice(m,'This setup page is stale.','err');stopWifiJoinPoll();return}if(w.handoffGeneration!==target.generation||w.ssid!==target.ssid){wifiNotice(m,'The card began another Wi-Fi setup. Checking current status…');resumeWifiObservation();return}"
              "if((w.transition==='handoff-ready'||w.transition==='handoff-abandoned')&&w.transitionPending===true&&w.apActive===true&&hasStationAddress(w)){target.readyReads++;if(target.readyReads<2){scheduleWifiJoinPoll(750,token);return}showWifiState(w);wifiNotice(m,'Connected to '+w.ssid+' at '+w.stationIp+'. Return this device to that network, then continue in Studio.','ok');scheduleWifiJoinPoll(5000,token);return}"
              "showWifiState(w);if(stationWifi(w)||disconnectedWifi(w)){if(m!==savedWifiNotice())wifiNotice(m,stationWifi(w)?'Connected to '+w.ssid+'. Return to Studio to continue.':wifiFailureText(w)||'The card could not connect.',stationWifi(w)?'ok':'err');resumeWifiObservation();return}"
              "target.readyReads=0;if(m!==savedWifiNotice()){const failure=wifiFailureText(w);wifiNotice(m,failure||'Connecting to '+w.ssid+'…',failure?'err':'wifi-busy');}"
              "scheduleWifiJoinPoll(Date.now()-target.startedAt<30000?1500:5000,token)};"
              "const startWifiJoinPoll=(cardId,generation,bootId,ssid,notice=$('msg'))=>{stopWifiJoinPoll();wifiJoinTarget={cardId,generation,bootId,ssid,notice,startedAt:Date.now(),readyReads:0,errors:0};scheduleWifiJoinPoll(750,wifiJoinPollToken)};"
              "const resumeWifiObservation=()=>{stopWifiJoinPoll();wifiJoinBootstrapPending=true;scheduleWifiJoinBootstrap(3000)};"
              "const recheckWifi=()=>{if(wifiSubmitting)return;wifiJoinBootstrapPending=true;wifiJoinBootstrapErrors=0;observeExistingWifiJoin()};"
              "document.addEventListener('visibilitychange',()=>{wifiJoinVisibilityEpoch++;if(document.hidden)clearWifiJoinTimer();else if(wifiJoinTarget){wifiJoinTarget.readyReads=0;scheduleWifiJoinPoll(100,wifiJoinPollToken)}else recheckWifi()});"
              "window.addEventListener('pagehide',()=>{++wifiJoinVisibilityEpoch;clearWifiJoinTimer()});"
              "window.addEventListener('pageshow',e=>{if(!e.persisted)return;showWifiState(null);wifiNotice(savedWifiNotice(),'Checking Wi-Fi status…');if(wifiJoinTarget){wifiJoinTarget.readyReads=0;scheduleWifiJoinPoll(100,wifiJoinPollToken)}else recheckWifi()});"
              "let pendingWifiSubmission=null;"
              "const reconcileWifiJoin=(s,w,pending,m)=>{if(s.cardId!==pending.cardId||s.bootId!==pending.bootId||w.ssid!==pending.ssid||w.handoffGeneration<=pending.generation)return false;pendingWifiSubmission=null;startWifiJoinPoll(s.cardId,w.handoffGeneration,s.bootId,pending.ssid,m);return true};"
              "const submitWifi=async(payload,ssid)=>{if(wifiSubmitting)return;wifiSubmitting=true;const btn=$('join'),reuse=$('reuse-wifi'),m=payload.reuseSaved?savedWifiNotice():$('msg');"
              "stopWifiJoinPoll();const token=wifiJoinPollToken,signature=wifiIntentSignature(payload,ssid);wifiJoinBootstrapPending=false;btn.disabled=true;if(reuse)reuse.disabled=true;"
              "showWifiState(null);wifiNotice(savedWifiNotice(),'Checking Wi-Fi status…');wifiNotice(m,'Checking the card…','wifi-busy');"
              "try{let before=await wifiStatusAfterClick(token);if(token!==wifiJoinPollToken)return;let w=checkedWifiStatus(before);"
              "const retry=pendingWifiSubmission;if(retry&&signature===retry.signature){if(reconcileWifiJoin(before,w,retry,m))return;"
              "if(w.handoffGeneration===retry.generation){before=await wifiStatusAfterClick(token);if(token!==wifiJoinPollToken)return;w=checkedWifiStatus(before);if(reconcileWifiJoin(before,w,retry,m))return}"
              "if(w.handoffGeneration!==retry.generation){pendingWifiSubmission=null;throw new Error('Card WiFi changed during retry. Review it before saving again.')}}"
              "if(payload.reuseSaved){if(w.configured!==true||w.ssid!==ssid)throw new Error('The saved network changed. Reopen setup to check it.');"
              "if(stationWifi(w)){showWifiState(w);resumeWifiObservation();return}"
              "if(!disconnectedWifi(w)){showWifiState(w);startWifiJoinPoll(before.cardId,w.handoffGeneration,before.bootId,ssid,m);return}}"
              "const pending={cardId:before.cardId,bootId:before.bootId,generation:w.handoffGeneration,ssid,signature};"
              "pendingWifiSubmission=pending;$('wifi-summary').hidden=false;wifiNotice(savedWifiNotice(),'Saving network settings…');wifiNotice(m,'Saving…','wifi-busy');try{const r=await post('/api/wifi',payload);if(token!==wifiJoinPollToken)return;"
              "if(r.accepted!==true||r.bootId!==before.bootId||!wifiGeneration(r.handoffGeneration)||r.handoffGeneration===pending.generation)throw new Error('The card did not confirm this WiFi save.');"
              "pendingWifiSubmission=null;startWifiJoinPoll(before.cardId,r.handoffGeneration,before.bootId,ssid,m);"
              "}catch(e){wifiNotice(m,'Checking whether the card saved…','wifi-busy');const s=await readWifiStatus();if(token!==wifiJoinPollToken)return;const after=checkedWifiStatus(s);"
              "if(reconcileWifiJoin(s,after,pending,m))return;if(after.handoffGeneration!==pending.generation){pendingWifiSubmission=null;throw new Error('Card WiFi changed during the save. Review it before saving again.')}showWifiState(after);wifiNotice(m,'Save is still unconfirmed. Select the action again to retry.','err')}}"
              "catch(e){if(token===wifiJoinPollToken){showWifiState(null,true);wifiNotice(m,e.message,'err')}}finally{wifiSubmitting=false;btn.disabled=false;reuse.disabled=false}};"
              "const observeExistingWifiJoin=async()=>{const token=wifiJoinPollToken,epoch=wifiJoinVisibilityEpoch,m=savedWifiNotice();if(!wifiJoinBootstrapPending||document.hidden)return;if(wifiJoinFlight){scheduleWifiJoinBootstrap(750);return}"
              "try{const s=await readWifiStatus();if(token!==wifiJoinPollToken||epoch!==wifiJoinVisibilityEpoch||document.hidden)return;"
              "let w;try{w=checkedWifiStatus(s)}catch(e){wifiJoinBootstrapPending=false;showWifiState(null,true);wifiNotice(m,e.message,'err');return}wifiJoinBootstrapErrors=0;"
              "if(['handoff-ready','handoff-abandoned'].includes(w.transition)&&w.apActive&&hasSavedWifi(w)){wifiJoinBootstrapPending=false;startWifiJoinPoll(s.cardId,w.handoffGeneration,s.bootId,w.ssid,m);return}"
              "showWifiState(w);scheduleWifiJoinBootstrap(stationWifi(w)?5000:1500)"
              "}catch(_){if(token===wifiJoinPollToken&&epoch===wifiJoinVisibilityEpoch&&!document.hidden&&wifiJoinBootstrapPending){wifiJoinBootstrapErrors++;const exhausted=wifiJoinBootstrapErrors>=3;showWifiState(null,exhausted);if(exhausted){wifiJoinBootstrapPending=false;wifiNotice(m,'Could not check Wi-Fi status.','err')}else{wifiNotice(m,'Checking Wi-Fi status…');scheduleWifiJoinBootstrap(5000*wifiJoinBootstrapErrors)}}}};"
              "$('wifi-status-retry').onclick=recheckWifi;"
              "const reuseWifi=$('reuse-wifi');reuseWifi.onclick=()=>{if(!reuseWifi.hidden)return submitWifi({reuseSaved:true},$('saved-ssid').textContent)};"
              "$('join').onclick=async()=>{const m=$('msg');const manual=$('ssid-manual').value.trim();const ssid=manual||$('ssid').value;"
              "if(!ssid){m.textContent='Choose a network or type its name first.';m.className='note err';return}"
              "await submitWifi({ssid:ssid,password:$('pw').value,hostname:$('hn').value,clearPassword:$('clear-password').checked},ssid)};"
              "observeExistingWifiJoin();");
  } else if (!needsCommissioning) {
    page += F("let patterns=[],currentId='',blackoutOn=false;"
              "const swClass=id=>'sw-'+id.replace(/[^a-z0-9-]/g,'-');"
              "const thumbnailClassFor=p=>swClass((p&&p.runtimePatternId)||(p&&p.preset)||(p&&p.id)||'aurora');"
              "const selectedPattern=()=>patterns.find(x=>x.id===currentId)||null;"
              "const setNow=p=>{$('now-name').textContent=p?p.label:'—';$('now-mode').textContent=p?p.mode:'—'};"
              "const studioUrlForPattern=id=>{const link=$('studio-link');let url=(link&&link.href)||'';try{const u=new URL(url,location.href);const pat=patterns.find(x=>x.id===id);if(id){if(pat&&pat.mode==='combo')u.searchParams.set('editLook',id);else u.searchParams.set('editPattern',id)}u.hash='#screen=card&section=overview';return u.href}catch(_){return url}};"
              "const openPatternStudio=(e,id)=>lwOpenStudio(e,studioUrlForPattern(id||currentId));"
              "$('edit-studio').onclick=e=>openPatternStudio(e,currentId);"
              "let patPending=false,patStreaming=false;"
              "const patError=t=>{$('pat-msg-text').textContent=t||'';$('pat-msg').style.display=t?'block':'none'};"
              "const renderGrid=()=>{const g=$('pat-grid');g.innerHTML='';g.setAttribute('aria-busy',String(patPending));patterns.forEach(p=>{const b=document.createElement('button');b.className='pat-btn'+(p.id===currentId?' active':'');b.innerHTML='<span class=\"name\"></span><span class=\"swatch '+thumbnailClassFor(p)+'\"></span>';b.querySelector('.name').textContent=p.label;b.disabled=patPending||patStreaming;b.onclick=()=>{if(patPending||patStreaming||p.id===currentId)return;patternControl.request(p.id)};g.appendChild(b)})};"
              // Minimal confirmed-control (same contract as the customer page's
              // makeConfirmedControl): optimistic render, rollback to the last
              // confirmed pattern on failed/non-ok POST, Retry re-sends.
              "const patternControl=(()=>{let confirmed='',active=0,failed=null;"
                "const request=async id=>{const req=++active;failed=null;patPending=true;currentId=id;renderGrid();setNow(selectedPattern());"
                  "try{const r=await post('/api/control',{patternId:id,syncZones:true});if(r.appliedPatternId!==id)throw new Error('Card did not confirm the requested pattern.');if(req!==active)return;confirmed=id;patPending=false;renderGrid();patError(null)}"
                  "catch(e){if(req!==active)return;failed=id;currentId=confirmed;patPending=false;renderGrid();setNow(selectedPattern());patError('Could not change pattern. '+((e&&e.message)||'Try again.'))}};"
                "const retry=()=>{if(failed===null)return;const id=failed;patError(null);return request(id)};"
                "const setConfirmed=id=>{active++;confirmed=id;failed=null;currentId=id;patPending=false;patError(null)};"
                "return{request,retry,setConfirmed}})();"
              "$('pat-retry').onclick=()=>patternControl.retry();"
              "const srcLabel=k=>k==='artnet'?'Madrix / Art-Net':k==='wled-realtime'?'designer live preview':'external source';"
              "const applyStream=s=>{const on=!!(s&&s.streaming);if(on)$('stream-src').textContent=srcLabel(s.frameSource);if(on===patStreaming)return;patStreaming=on;$('stream-note').style.display=on?'block':'none';renderGrid()};"
              "$('stream-cancel').onclick=async()=>{try{await post('/api/control',{cancelStream:true});applyStream({streaming:false})}catch(_){}};"
              "const pollStream=async()=>{try{const s=await get('/api/status');applyStream(s)}catch(_){}};"
              "setInterval(pollStream,1000);"
              "const loadOnce=async()=>{try{"
                "const s=await get('/api/status');"
                "const p=await get('/api/patterns');"
                "patterns=p.patterns||[];patternControl.setConfirmed(p.currentId||'');"
                "applyStream(s);"
                "blackoutOn=!!s.blackout;"
                "setNow(selectedPattern());"
                "renderGrid();"
                "$('blackout').classList.toggle('primary',blackoutOn);"
                "$('b-val').textContent=Math.round(($('brightness').value)/100*100)+'%';"
                "$('s-val').textContent=(($('speed').value)/100).toFixed(2)+'×';"
                "$('h-val').textContent=$('hue').value;"
              "}catch(e){}};"
              // Coalescing in-flight sender — at most 1 request per slider in flight
              "const makeSender=(key,fmt)=>{let pending=null,inflight=false;const flush=async()=>{if(inflight||pending===null)return;inflight=true;const v=pending;pending=null;try{const r=await post('/api/control',{[key]:v});if(typeof r[key]!=='undefined')fmt(r[key])}catch(e){}finally{inflight=false;if(pending!==null)flush()}};return v=>{pending=v;flush()}};"
              "const sendB=makeSender('brightness',v=>$('b-val').textContent=Math.round(v*100)+'%');"
              "const sendS=makeSender('speed',v=>$('s-val').textContent=v.toFixed(2)+'×');"
              "const sendH=makeSender('hueShift',v=>$('h-val').textContent=v);"
              "$('brightness').oninput=e=>{$('b-val').textContent=e.target.value+'%';sendB(parseInt(e.target.value,10)/100)};"
              "$('speed').oninput=e=>{$('s-val').textContent=(e.target.value/100).toFixed(2)+'×';sendS(parseInt(e.target.value,10)/100)};"
              "$('hue').oninput=e=>{$('h-val').textContent=e.target.value;sendH(parseInt(e.target.value,10))};"
              "$('prev').onclick=async()=>{await post('/api/control',{previous:true});loadOnce()};"
              "$('next').onclick=async()=>{await post('/api/control',{next:true});loadOnce()};"
              "$('blackout').onclick=async()=>{blackoutOn=!blackoutOn;$('blackout').classList.toggle('primary',blackoutOn);await post('/api/control',{blackout:blackoutOn})};"
              "const refreshWiringSafety=async()=>{try{const s=await get('/api/wiring/status');const el=$('wiring-safe-status');el.textContent=s.state==='testing'?'Testing new wiring — confirm it in Studio before the timer ends.':s.state==='staged'?'New wiring is staged but the working setup is still active.':'Current setup is safe.';el.className='note '+(s.state==='known-good'?'ok':'')}catch(_){}};"
              "$('restore-wiring').onclick=async()=>{const el=$('wiring-safe-status');try{el.textContent='Restoring the working setup…';const r=await post('/api/recover-lights',{patternId:'warm-white',brightness:.65,syncZones:true});if(r.rebooting){el.textContent='Working setup selected. The card is rebooting and will show warm white after restart.'}else if(r.diagnostics&&r.diagnostics.frameSubmitted){el.textContent='Working setup restored and recovery light sent.'}else{el.textContent='Working setup selected, but no recovery frame was submitted.'}el.className='note '+((r.rebooting||(r.diagnostics&&r.diagnostics.frameSubmitted))?'ok':'err')}catch(e){el.textContent=e.message;el.className='note err'}};"
              "$('find-wire').onclick=async()=>{const el=$('wiring-safe-status');try{const d=await post('/api/wiring/discover',{step:0});el.textContent=(d.rebooting||d.requiresReboot?'Card is restarting into wire discovery. Reconnect, then watch':'Watch')+' the dim amber pulse on GPIO '+d.pin+' (step '+(d.step+1)+' of '+d.stepCount+'). Confirm what you observe before trying step '+(d.nextStep+1)+'.'}catch(e){el.textContent=e.message;el.className='note err'}};"
              "$('identify').onclick=()=>{post('/api/identify',{});const m=$('set-msg');m.textContent='Watch the strip — it will flash 3 times.';m.className='note ok';setTimeout(()=>m.textContent='',3000)};"
              "$('reboot').onclick=async()=>{if(!confirm('Reboot the card? Everything stays saved; the strip will go dark for ~5 seconds.'))return;const m=$('set-msg');m.textContent='Rebooting…';m.className='note';await post('/api/reboot',{})};"
              "$('change-wifi').onclick=()=>{location.href='/?wifiSetup=1&editWifi=1'};"
              "$('factory').onclick=async()=>{const v=$('factory-confirm').value;if(v!=='RESET'){const m=$('set-msg');m.textContent='Type RESET in the box above first.';m.className='note err';return}const m=$('set-msg');m.textContent='Erasing everything and rebooting…';m.className='note';try{await post('/api/factory-reset',{confirm:'RESET'})}catch(e){}};"
              "$('rn-save').onclick=async()=>{const m=$('set-msg');m.textContent='Saving…';m.className='note';"
                "const r=await post('/api/rename',{pieceName:$('rn-piece').value,hostname:$('rn-host').value});"
                "if(r.ok){m.textContent='Saved. Reboot to use new hostname.';m.className='note ok'}else{m.textContent=r.error||'Failed';m.className='note err'}};"
              "get('/api/firmware-info').then(d=>{const f=$('fw-info');f.textContent='build '+(d.buildNumber>0?d.buildNumber:'unknown')+' • '+(d.freeHeap/1024|0)+'KB free • '+d.rssi+' dBm'}).catch(()=>{});"
              "loadOnce();refreshWiringSafety();");
  }

  page += F("</script></body></html>");
  server.send(200, "text/html", page);
}

void handleStatus() {
  sendCors();
  String body = runtimeStatusJson(
    *runtimeConfigPtr,
    *errorCodePtr,
    *totalPixelsPtr,
    *currentLookIndexPtr
  );
  // Inject streaming state. Keeps runtimeStatusJson() decoupled from the
  // Art-Net / WLED-realtime layer; the customer page polls /api/status so
  // it only needs the flag + source label.
  uint8_t src = runtimeFrameSource();
  const char* srcLabel = src == 1 ? "wled-realtime" : src == 2 ? "artnet" : "internal";
  int lastBrace = body.lastIndexOf('}');
  if (lastBrace > 0) {
    // maxMilliampsSource makes the silent throttle visible: FastLED scales
    // brightness to hold the ceiling either way, so an installer who wired
    // 100 A but never set a value deserves to be told the card is holding it
    // to 1500 mA. Reported, never enforced — nothing refuses a config for it.
    JsonDocument nativeArmStatus(lwPsramJsonAllocator());
    JsonArray armedZoneIds = nativeArmStatus.to<JsonArray>();
    for (uint8_t i = 0; i < runtimeConfigPtr->zoneCount; i++) {
      if (!runtimeNativeZoneArmed(runtimeConfigPtr->zones[i].id)) continue;
      armedZoneIds.add(runtimeConfigPtr->zones[i].id);
    }
    String armedZones;
    serializeJson(nativeArmStatus, armedZones);
    const bool nativeRendering = runtimeNativeRenderArmed() &&
        runtimeNativeFadeScale() > 0.0f && !runtimeIsBlackedOut() &&
        !runtimeIsStreaming();
    String tail = String(",\"streaming\":") + (runtimeIsStreaming() ? "true" : "false") +
                  ",\"frameSource\":\"" + srcLabel + "\"" +
                  ",\"nativeRenderArmSupported\":true" +
                  ",\"nativeRenderArmed\":" + (runtimeNativeRenderArmed() ? "true" : "false") +
                  ",\"nativeRendering\":" + (nativeRendering ? "true" : "false") +
                  ",\"nativeFadeScale\":" + String(runtimeNativeFadeScale(), 3) +
                  ",\"nativeArmedZones\":" + armedZones +
                  ",\"projectHead\":\"" + lightweaverProjectRepository().currentHead() + "\"" +
                  ",\"maxMilliamps\":" + String(runtimeConfigPtr->maxMilliamps) +
                  ",\"maxMilliampsSource\":\"" +
                  (runtimeConfigPtr->maxMilliampsExplicit ? "config" : "default") + "\"" +
                  ",\"playlist\":" + runtimePlaylistStatusJson() + "}";
    body = body.substring(0, lastBrace) + tail;
  }
  server.send(200, "application/json", body);
}

void handleConfigPost() {
  sendCors();
  RuntimeRequestBodyRelease bodyRelease;
  if (!runtimeRequestBodyReady || runtimeRequestBodyRejected || !runtimeRequestBody) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing json body\"}");
    return;
  }
  const size_t requestBytes = runtimeRequestBodyLength;
  String requestJson(reinterpret_cast<const char*>(runtimeRequestBody));
  // The String now holds its own copy; free the body before the save path
  // makes its own allocations for a project of up to 64 KiB.
  releaseRuntimeRequestBody();
  if (requestJson.length() != requestBytes) {
    server.send(503, "application/json",
                "{\"ok\":false,\"error\":\"not enough memory to read the project; runtime unchanged\"}");
    return;
  }
  String message;
  bool wiringChanged = false;
  if (!runtimeConfigJsonChangesWiring(requestJson, *runtimeConfigPtr, wiringChanged, message)) {
    server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + message + "\"}");
    return;
  }
  if (wiringChanged) {
    String activationId;
    bool staged = stageRuntimeConfigJson(requestJson, activationId, message);
    JsonDocument response(lwPsramJsonAllocator());
    response["ok"] = staged;
    response["state"] = staged ? "staged" : "known-good";
    if (staged) response["activationId"] = activationId;
    response[staged ? "message" : "error"] = message;
    response["requiresReboot"] = false;
    response["requiresConfirmation"] = staged;
    String body;
    serializeJson(response, body);
    server.send(staged ? 200 : 400, "application/json", body);
    return;
  }
  lightweaverCrashNoteSave(true);
  bool ok = saveRuntimeConfigJson(requestJson, *runtimeConfigPtr, message);
  lightweaverCrashNoteSave(false);
  if (!ok) {
    server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + message + "\"}");
    return;
  }
  runtimeApplySavedConfig();
  runtimeMarkRestartPending();
  runtimeArmConfigRestartFallback();
  server.send(200, "application/json", String("{\"ok\":true,\"message\":\"") + message + "\",\"requiresReboot\":true}");
}

// Sends a JSON reply whose size grows with the project (looks, zones,
// playlist). It never builds the body as one String: the core's
// String::changeBuffer keeps the old length in a uint16_t, so a String that
// grows past 65,535 bytes wraps and a 114,847-byte /api/patterns reply came
// out garbled (bench card, 2026-12-04). Instead Content-Length comes from
// measureJson, the headers go out, and serializeJson writes straight into a
// small buffer that is handed to ClientGuardedWebServer's bounded, sliced
// write. The bytes on the wire are exactly serializeJson(doc), as before.
class LwHttpJsonBodyWriter final : public Print {
 public:
  explicit LwHttpJsonBodyWriter(WebServer& web): web_(web) {}
  size_t write(uint8_t c) override { return write(&c, 1); }
  size_t write(const uint8_t* data, size_t length) override {
    if (failed_) return 0;
    size_t taken = 0;
    while (taken < length) {
      if (used_ == sizeof(buffer_) && !flushBody()) return taken;
      const size_t room = sizeof(buffer_) - used_;
      const size_t part = length - taken < room ? length - taken : room;
      memcpy(buffer_ + used_, data + taken, part);
      used_ += part;
      taken += part;
    }
    return taken;
  }
  bool flushBody() {
    if (failed_) return false;
    if (!used_) return true;
    WiFiClient client = web_.client();
    if (!client.connected()) { failed_ = true; return false; }
    web_.sendContent(buffer_, used_);
    if (!web_.client().connected()) { failed_ = true; return false; }
    used_ = 0;
    return true;
  }
  bool failed() const { return failed_; }
 private:
  WebServer& web_;
  char buffer_[kLwHttpWriteSliceBytes];
  size_t used_ = 0;
  bool failed_ = false;
};

void sendJsonDocument(int code, JsonDocument& doc) {
  const size_t length = measureJson(doc);
  server.sendHeadersForBody(code, "application/json", length);
  LwHttpJsonBodyWriter writer(server);
  serializeJson(doc, writer);
  writer.flushBody();
#ifdef LW_HTTP_WRITE_TRACE
  Serial.printf("[json] length=%u failed=%u\n", static_cast<unsigned>(length), writer.failed() ? 1u : 0u);
#endif
}

bool readWiringRequest(JsonDocument& doc, String& error) {
  if (!server.hasArg("plain") || !server.arg("plain").length()) {
    error = "missing json body";
    return false;
  }
  DeserializationError parseError = deserializeJson(doc, server.arg("plain"));
  if (parseError) {
    error = String("json parse failed: ") + parseError.c_str();
    return false;
  }
  return true;
}

void sendWiringOperation(bool ok, const String& state, const String& activationId,
                         const String& message, bool rebooting = false) {
  JsonDocument doc;
  doc["ok"] = ok;
  doc["state"] = state;
  if (activationId.length()) doc["activationId"] = activationId;
  if (ok) doc["message"] = message;
  else doc["error"] = message;
  doc["rebooting"] = rebooting;
  doc["remainingProbationMs"] = state == "testing" ? LW_WIRING_PROBATION_MS : 0;
  doc["nextStep"] = state == "staged" ? "activate" :
                    state == "testing" ? "confirm-physical-lights" :
                    state == "rolled-back" ? "find-led-wire" : "none";
  JsonArray outputs = doc["currentOutputs"].to<JsonArray>();
  for (uint8_t i = 0; i < runtimeConfigPtr->outputCount; i++) {
    JsonObject output = outputs.add<JsonObject>();
    output["id"] = runtimeConfigPtr->outputs[i].id;
    output["pin"] = runtimeConfigPtr->outputs[i].pin;
    output["pixels"] = runtimeConfigPtr->outputs[i].pixels;
  }
  String body;
  serializeJson(doc, body);
  server.send(ok ? 200 : 400, "application/json", body);
}

void handleWiringStatus() {
  sendCors();
  server.send(200, "application/json", runtimeWiringSafetyStatus());
}

void handleWiringCandidate() {
  sendCors();
  JsonDocument doc(lwPsramJsonAllocator());
  String message;
  RuntimeRequestBodyRelease bodyRelease;
  if (!runtimeRequestBodyReady || runtimeRequestBodyRejected || !runtimeRequestBody) {
    sendWiringOperation(false, "known-good", "", "missing json body");
    return;
  }
  DeserializationError parseError = deserializeJson(doc, runtimeRequestBody, runtimeRequestBodyLength);
  runtimeRequestBodyReady = false;
  if (parseError) {
    message = String("json parse failed: ") + parseError.c_str();
    sendWiringOperation(false, "known-good", "", message);
    return;
  }
  JsonVariant candidate = doc["candidate"];
  if (doc.size() != 1 || candidate.isNull() || !candidate.is<JsonObject>()) {
    sendWiringOperation(false, "known-good", "", "candidate config missing");
    return;
  }
  String candidateJson;
  serializeJson(candidate, candidateJson);
  String canonicalEnvelope = String("{\"candidate\":") + candidateJson + "}";
  if (candidateJson.length() > LW_MAX_RUNTIME_REQUEST_BODY_BYTES ||
      runtimeRequestExpectedLength != candidateJson.length() + LW_CANDIDATE_ENVELOPE_BYTES ||
      canonicalEnvelope.length() != runtimeRequestExpectedLength ||
      memcmp(canonicalEnvelope.c_str(), runtimeRequestBody, runtimeRequestExpectedLength) != 0) {
    sendWiringOperation(false, "known-good", "", "candidate envelope must be canonical and within config capacity");
    return;
  }
  // candidateJson is its own copy; free the body before staging allocates.
  releaseRuntimeRequestBody();
  String activationId;
  bool ok = stageRuntimeConfigJson(candidateJson, activationId, message);
  sendWiringOperation(ok, ok ? "staged" : "known-good", activationId, message);
}

String wiringActivationId(JsonDocument& doc) {
  return String(doc["activationId"] | "");
}

void handleWiringActivate() {
  sendCors();
  JsonDocument doc;
  String message;
  if (!readWiringRequest(doc, message)) {
    sendWiringOperation(false, "staged", "", message);
    return;
  }
  String activationId = wiringActivationId(doc);
  bool ok = runtimeActivateWiringCandidate(activationId, message);
  sendWiringOperation(ok, ok ? "testing" : "staged", activationId, message, ok);
  if (ok) { delay(250); ESP.restart(); }
}

void handleWiringConfirm() {
  sendCors();
  JsonDocument doc;
  String message;
  if (!readWiringRequest(doc, message)) {
    sendWiringOperation(false, "testing", "", message);
    return;
  }
  String activationId = wiringActivationId(doc);
  bool ok = runtimeConfirmWiringCandidate(activationId, message);
  sendWiringOperation(ok, ok ? "known-good" : "testing", activationId, message);
}

void handleWiringRollback() {
  sendCors();
  JsonDocument doc;
  String message;
  if (!readWiringRequest(doc, message)) {
    sendWiringOperation(false, "testing", "", message);
    return;
  }
  String activationId = wiringActivationId(doc);
  bool ok = runtimeRollbackWiringCandidate(activationId, message);
  sendWiringOperation(ok, ok ? "rolled-back" : "testing", activationId, message, ok);
  if (ok) { delay(250); ESP.restart(); }
}

void handleWiringDiscover() {
  sendCors();
  JsonDocument doc;
  if (server.hasArg("plain") && server.arg("plain").length()) {
    DeserializationError parseError = deserializeJson(doc, server.arg("plain"));
    if (parseError) {
      server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + parseError.c_str() + "\"}");
      return;
    }
  }
  long stepValue = doc["step"].is<long>()
      ? doc["step"].as<long>()
      : (doc["batch"] | 0L);
  if (stepValue < 0 || stepValue > 255) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"discovery step out of range\"}");
    return;
  }
  uint8_t step = static_cast<uint8_t>(stepValue);
  String body;
  bool shouldReboot = false;
  bool ok = false;
  if (doc["stop"] | false) {
    String message;
    ok = runtimeStopSafeDiscovery(message);
    JsonDocument response;
    response["ok"] = ok;
    response["state"] = ok ? "known-good" : "safe-mode";
    response[ok ? "message" : "error"] = message;
    response["requiresReboot"] = ok;
    response["assignments"].to<JsonArray>();
    serializeJson(response, body);
    shouldReboot = ok;
  } else {
    body = runtimeSafeDiscoveryOutput(step);
    JsonDocument response;
    if (!deserializeJson(response, body)) {
      ok = response["ok"] | false;
      shouldReboot = ok && (response["requiresReboot"] | false);
    }
  }
  server.send(ok ? 200 : 400, "application/json", body);
  if (shouldReboot) { delay(250); ESP.restart(); }
}

void handleWifiPost() {
  sendCors();
  if (!wifiRequestBodyReady || wifiRequestBodyRejected) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"wifi request body unavailable\"}");
    return;
  }
  String request(reinterpret_cast<const char*>(wifiRequestBody), wifiRequestBodyLength);
  wifiRequestBodyReady = false;
  wifiRequestBodyLength = 0;
  String message;
  bool ok = saveWifiConfigJson(request, *runtimeConfigPtr, message);
  if (!ok) {
    server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + message + "\"}");
    return;
  }
  // An explicit setup-page submission supersedes an outstanding USB attempt.
  // Clear its correlation so USB polling cannot misattribute the new network.
  uint32_t priorGeneration = max(runtimeConfigPtr->wifiRuntime.connectivity.generation,
                                 usbWifiAttemptGeneration);
  webJoinWaitsForPriorStop = usbWifiJoinStartAt && !usbWifiStationStopped;
  usbWifiJoinStartAt = 0;
  usbWifiObserveDisconnects = false;
  usbWifiAttemptId = "";
  usbWifiAttemptGeneration = 0;
  usbWifiJoinFailed = false;
  // These credentials were typed on the card's own setup page, which is its own
  // explicit decision. A network kept by a USB change must not later be
  // restored over them.
  if (usbWifiFallbackKept || previousWifiCredentialsStashed()) discardPreviousWifiCredentials();
  usbWifiFallbackKept = false;
  usbWifiRollbackPending = false;
  usbWifiPreviousRestored = false;
  webJoinRequiresFence = true;
  uint32_t generation = priorGeneration + 1U;
  if (generation == 0) generation = 1;
  beginStationJoin(*runtimeConfigPtr, generation);
  JsonDocument response;
  response["ok"] = true;
  response["accepted"] = true;
  response["transition"] = "joining";
  response["handoffGeneration"] = generation;
  response["bootId"] = runtimeBootId();
  response["message"] = message;
  String body;
  serializeJson(response, body);
  server.send(202, "application/json", body);
}

void handleWifiHandoffAck() {
  sendCors();
  if (!wifiRequestBodyReady || wifiRequestBodyRejected) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"wifi acknowledgement body unavailable\"}");
    return;
  }
  JsonDocument doc;
  DeserializationError error = deserializeJson(
      doc, wifiRequestBody, wifiRequestBodyLength);
  wifiRequestBodyReady = false;
  wifiRequestBodyLength = 0;
  if (error || !doc.is<JsonObject>() ||
      !doc["handoffGeneration"].is<uint32_t>() ||
      !doc["bootId"].is<const char*>()) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"handoffGeneration and bootId are required\"}");
    return;
  }
  uint32_t generation = doc["handoffGeneration"].as<uint32_t>();
  String requestBootId = doc["bootId"].as<const char*>();
  if (requestBootId != runtimeBootId()) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"handoff boot is not current\"}");
    return;
  }
  const lightweaver::ConnectivityState& state =
      runtimeConfigPtr->wifiRuntime.connectivity;
  bool acknowledgeablePhase =
      state.phase == lightweaver::ConnectivityPhase::HandoffReady ||
      state.phase == lightweaver::ConnectivityPhase::HandoffAbandoned;
  if (generation == 0 || generation != state.generation ||
      !acknowledgeablePhase) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"handoff generation is not current\"}");
    return;
  }
  bool stationOrigin = WiFi.status() == WL_CONNECTED &&
      server.client().localIP() == WiFi.localIP();
  if (!stationOrigin) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"acknowledgement must arrive through the station interface\"}");
    return;
  }
  if (apTeardownScheduled && apTeardownGeneration == generation) {
    server.send(200, "application/json", "{\"ok\":true,\"accepted\":true,\"duplicate\":true}");
    return;
  }
  server.send(200, "application/json", "{\"ok\":true,\"accepted\":true}");
  scheduleApTeardown(generation);
}

// A station scan parks the shared radio off the AP's channel for seconds at a
// time, during which the setup hotspot stops beaconing and associated phones
// time out. So scans are on demand only and never re-armed after a successful
// read. They are NOT refused while a join is in flight: a card that already has
// credentials sits in Joining almost continuously, and refusing there left the
// setup page with a permanently empty network list — the one thing that page
// exists to show. A scan started mid-association can fail; the rate limit lets
// it retry until the radio is free instead of hammering it every poll.
void handleWifiScan() {
  sendCors();
  int16_t found = WiFi.scanComplete();
  // Rescan is the only way to discard a cached list, so it is an explicit user
  // action rather than something every poll triggers.
  if (found >= 0 && server.arg("refresh") == "1") {
    WiFi.scanDelete();
    lastScanStartMs = 0;
    found = WIFI_SCAN_FAILED;
  }
  // A completed scan that found NOTHING is not an answer, it is a scan that
  // lost the race with the radio — the AP beacon, an in-flight join, or a
  // channel switch. Serving it as final is what put "No networks found" on the
  // setup page and made pressing Rescan a required step of setup: the owner's
  // network was always there, the card had simply stopped looking. Fold it into
  // the retry branch so the card keeps looking on its own. A location that
  // genuinely has no networks still ends at the same message, one poll budget
  // later, with the manual name field beside it.
  if (found == 0) {
    WiFi.scanDelete();
    found = WIFI_SCAN_FAILED;
  }
  if (found == WIFI_SCAN_RUNNING) {
    server.send(200, "application/json", "{\"scanning\":true,\"networks\":[]}");
    return;
  }
  if (found == WIFI_SCAN_FAILED || found == -2) {
    uint32_t now = millis();
    if (lastScanStartMs == 0 ||
        uint32_t(now - lastScanStartMs) >= LW_WIFI_SCAN_RETRY_MS) {
      lastScanStartMs = now == 0 ? 1 : now;
      WiFi.scanNetworks(true, false);
    }
    server.send(200, "application/json", "{\"scanning\":true,\"networks\":[]}");
    return;
  }
  // Which networks survive the bound decides whether the owner's own network is
  // in the picker, and the raw scan is the wrong order for that. It arrives in
  // discovery order, and a mesh or dual-band router publishes one SSID several
  // times over — so a truncated raw list could spend every slot on duplicates
  // and far-away neighbours while the network the owner is standing inside sat
  // below the cut. Pressing Rescan reshuffled discovery order and it "appeared",
  // which is how a list problem read as a scanning problem. One row per name,
  // strongest first, and the bound then only ever drops the weakest.
  struct ScanEntry { int index; int32_t rssi; };
  ScanEntry entries[LW_WIFI_SCAN_MAX_NETWORKS];
  int count = 0;
  for (int i = 0; i < found; i++) {
    String ssid = WiFi.SSID(i);
    // A hidden network has no name to select, and renders as a blank row.
    if (!ssid.length()) continue;
    int32_t rssi = WiFi.RSSI(i);
    int existing = -1;
    for (int j = 0; j < count; j++) {
      if (WiFi.SSID(entries[j].index) == ssid) { existing = j; break; }
    }
    if (existing >= 0) {
      // Same network, nearer radio: keep the one the card can actually hear.
      if (rssi > entries[existing].rssi) entries[existing] = ScanEntry{i, rssi};
      continue;
    }
    if (count < LW_WIFI_SCAN_MAX_NETWORKS) {
      entries[count++] = ScanEntry{i, rssi};
      continue;
    }
    int weakest = 0;
    for (int j = 1; j < count; j++) {
      if (entries[j].rssi < entries[weakest].rssi) weakest = j;
    }
    if (rssi > entries[weakest].rssi) entries[weakest] = ScanEntry{i, rssi};
  }
  // Insertion sort, strongest first. `count` is bounded by the cap above, so
  // this is a few dozen comparisons at worst.
  for (int i = 1; i < count; i++) {
    ScanEntry key = entries[i];
    int j = i - 1;
    while (j >= 0 && entries[j].rssi < key.rssi) { entries[j + 1] = entries[j]; j--; }
    entries[j + 1] = key;
  }

  JsonDocument doc;
  doc["scanning"] = false;
  JsonArray arr = doc["networks"].to<JsonArray>();
  for (int i = 0; i < count; i++) {
    JsonObject net = arr.add<JsonObject>();
    net["ssid"] = WiFi.SSID(entries[i].index);
    net["rssi"] = entries[i].rssi;
    net["secure"] = WiFi.encryptionType(entries[i].index) != WIFI_AUTH_OPEN;
  }
  // Results are kept, not deleted-and-rescanned: the channel of the chosen
  // network is read back from them when the join starts.
  String out;
  serializeJson(doc, out);
  server.send(200, "application/json", out);
}

void handleReboot() {
  sendCors();
  runtimeMarkRestartPending();
  server.send(200, "application/json", "{\"ok\":true,\"message\":\"rebooting\"}");
  delay(150);
  ESP.restart();
}

void handleControlPost();
void handleClientPlaylistPost();
void handleClientPatternPost();

// WiFi mutation bodies are tiny and security-sensitive. Use WebServer's raw
// path so an attacker cannot make the framework allocate a Content-Length-
// sized String before our endpoint sees the request.
void handleWifiRequestRaw(const String& uri, HTTPRaw& raw) {
  if (raw.status == RAW_START) {
    wifiRequestBodyLength = 0;
    wifiRequestBodyReady = false;
    wifiRequestBodyRejected = false;
    wifiRequestExpectedLength = server.clientContentLength();
    wifiRequestBodyLimit = uri == "/api/wifi/handoff-ack"
        ? LW_MAX_WIFI_ACK_REQUEST_BODY_BYTES
        : LW_MAX_WIFI_REQUEST_BODY_BYTES;
    if (wifiRequestExpectedLength == 0 ||
        wifiRequestExpectedLength > wifiRequestBodyLimit) {
      wifiRequestBodyRejected = true;
      sendCors();
      int status = wifiRequestExpectedLength == 0 ? 411 : 413;
      const char* message = status == 411
          ? "content length required" : "wifi request too large";
      server.send(status, "application/json",
                  String("{\"ok\":false,\"error\":\"") + message + "\"}");
      server.client().stop();
    }
    return;
  }
  if (raw.status == RAW_WRITE) {
    if (wifiRequestBodyRejected) return;
    if (wifiRequestBodyLength + raw.currentSize > wifiRequestExpectedLength ||
        wifiRequestBodyLength + raw.currentSize > wifiRequestBodyLimit) {
      wifiRequestBodyRejected = true;
      sendCors();
      server.send(413, "application/json",
                  "{\"ok\":false,\"error\":\"wifi request too large\"}");
      server.client().stop();
      return;
    }
    memcpy(wifiRequestBody + wifiRequestBodyLength, raw.buf, raw.currentSize);
    wifiRequestBodyLength += raw.currentSize;
    return;
  }
  if (raw.status == RAW_END) {
    if (wifiRequestBodyRejected) return;
    if (wifiRequestBodyLength != wifiRequestExpectedLength) {
      wifiRequestBodyRejected = true;
      sendCors();
      server.send(400, "application/json",
                  "{\"ok\":false,\"error\":\"partial wifi request\"}");
      server.client().stop();
      return;
    }
    wifiRequestBody[wifiRequestBodyLength] = 0;
    wifiRequestBodyReady = true;
    return;
  }
  if (raw.status == RAW_ABORTED) {
    wifiRequestBodyLength = 0;
    wifiRequestExpectedLength = 0;
    wifiRequestBodyReady = false;
    wifiRequestBodyRejected = false;
  }
}

class BoundedWifiRequestHandler final : public RequestHandler {
 public:
  bool canHandle(HTTPMethod method, String uri) override {
    return method == HTTP_POST &&
        (uri == "/api/wifi" || uri == "/api/wifi/handoff-ack");
  }
  bool canUpload(String uri) override { (void)uri; return false; }
  bool canRaw(String uri) override {
    return uri == "/api/wifi" || uri == "/api/wifi/handoff-ack";
  }
  bool handle(WebServer& webServer, HTTPMethod method, String uri) override {
    (void)webServer;
    if (!canHandle(method, uri)) return false;
    if (uri == "/api/wifi") handleWifiPost();
    else handleWifiHandoffAck();
    return true;
  }
  void raw(WebServer& webServer, String uri, HTTPRaw& rawBody) override {
    (void)webServer;
    if (canRaw(uri)) handleWifiRequestRaw(uri, rawBody);
  }
};

void handleRuntimeRequestRaw(const String& uri, HTTPRaw& raw) {
  if (raw.status == RAW_START) {
    releaseRuntimeRequestBody();
    runtimeRequestBodyRejected = false;
    runtimeRequestExpectedLength = server.clientContentLength();
    runtimeRequestBodyLimit = uri == "/api/wiring/candidate"
      ? LW_MAX_CANDIDATE_REQUEST_BODY_BYTES
      : LW_MAX_RUNTIME_REQUEST_BODY_BYTES;
    if (runtimeRequestExpectedLength == 0 ||
        runtimeRequestExpectedLength > runtimeRequestBodyLimit) {
      runtimeRequestBodyRejected = true;
      sendCors();
      int status = runtimeRequestExpectedLength == 0 ? 411 : 413;
      const char* error = runtimeRequestExpectedLength == 0 ? "content length required" : "runtime request too large";
      server.send(status, "application/json", String("{\"ok\":false,\"error\":\"") + error + "\"}");
      server.client().stop();
      return;
    }
    if (!allocateRuntimeRequestBody(runtimeRequestExpectedLength)) {
      runtimeRequestBodyRejected = true;
      sendCors();
      server.send(503, "application/json",
                  "{\"ok\":false,\"error\":\"not enough memory to receive the project; runtime unchanged\"}");
      server.client().stop();
    }
    return;
  }
  if (raw.status == RAW_WRITE) {
    if (runtimeRequestBodyRejected || !runtimeRequestBody) return;
    if (runtimeRequestBodyLength + raw.currentSize > runtimeRequestExpectedLength ||
        runtimeRequestBodyLength + raw.currentSize > runtimeRequestBodyLimit) {
      runtimeRequestBodyRejected = true;
      releaseRuntimeRequestBody();
      sendCors();
      server.send(413, "application/json", "{\"ok\":false,\"error\":\"runtime request too large\"}");
      server.client().stop();
      return;
    }
    memcpy(runtimeRequestBody + runtimeRequestBodyLength, raw.buf, raw.currentSize);
    runtimeRequestBodyLength += raw.currentSize;
    return;
  }
  if (raw.status == RAW_END) {
    if (runtimeRequestBodyRejected || !runtimeRequestBody) return;
    if (runtimeRequestBodyLength != runtimeRequestExpectedLength) {
      runtimeRequestBodyRejected = true;
      releaseRuntimeRequestBody();
      sendCors();
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"partial runtime request\"}");
      server.client().stop();
      return;
    }
    runtimeRequestBody[runtimeRequestBodyLength] = 0;
    runtimeRequestBodyReady = true;
    return;
  }
  if (raw.status == RAW_ABORTED) {
    releaseRuntimeRequestBody();
    runtimeRequestExpectedLength = 0;
    runtimeRequestBodyRejected = false;
  }
}

class BoundedRuntimeRequestHandler final : public RequestHandler {
 public:
  bool canHandle(HTTPMethod method, String uri) override {
    return method == HTTP_POST && (uri == "/api/config" || uri == "/api/wiring/candidate");
  }
  bool canUpload(String uri) override { (void)uri; return false; }
  bool canRaw(String uri) override { return uri == "/api/config" || uri == "/api/wiring/candidate"; }
  bool handle(WebServer& webServer, HTTPMethod method, String uri) override {
    (void)webServer;
    if (!canHandle(method, uri)) return false;
    if (uri == "/api/config") handleConfigPost();
    else handleWiringCandidate();
    return true;
  }
  void raw(WebServer& webServer, String uri, HTTPRaw& rawBody) override {
    (void)webServer;
    if (canRaw(uri)) handleRuntimeRequestRaw(uri, rawBody);
  }
};

// Arduino-ESP32 WebServer normally allocates a Content-Length-sized plainBuf
// before invoking a POST handler. Registering the custom RequestHandler below
// selects its raw path immediately after headers instead: oversized requests
// are closed at RAW_START, while accepted bodies use only this fixed buffer.
void handleControlRaw(HTTPRaw& raw) {
  if (raw.status == RAW_START) {
    controlRequestBodyLength = 0;
    controlRequestBodyReady = false;
    controlRequestBodyRejected = false;
    if (server.clientContentLength() > LW_MAX_CONTROL_BODY_BYTES) {
      controlRequestBodyRejected = true;
      sendCors();
      server.send(413, "application/json", "{\"ok\":false,\"error\":\"control request too large\"}");
      server.client().stop();
    }
    return;
  }

  if (raw.status == RAW_WRITE) {
    if (controlRequestBodyRejected) return;
    if (controlRequestBodyLength + raw.currentSize > LW_MAX_CONTROL_BODY_BYTES) {
      controlRequestBodyRejected = true;
      sendCors();
      server.send(413, "application/json", "{\"ok\":false,\"error\":\"control request too large\"}");
      server.client().stop();
      return;
    }
    memcpy(controlRequestBody + controlRequestBodyLength, raw.buf, raw.currentSize);
    controlRequestBodyLength += raw.currentSize;
    return;
  }

  if (raw.status == RAW_END) {
    if (controlRequestBodyRejected) return;
    controlRequestBody[controlRequestBodyLength] = 0;
    controlRequestBodyReady = true;
    return;
  }

  if (raw.status == RAW_ABORTED) {
    controlRequestBodyLength = 0;
    controlRequestBodyReady = false;
    controlRequestBodyRejected = false;
  }
}

class BoundedControlRequestHandler final : public RequestHandler {
 public:
  bool canHandle(HTTPMethod method, String uri) override {
    return method == HTTP_POST && (uri == "/api/control" || uri == "/api/client-playlist" || uri == "/api/client-pattern");
  }

  bool canUpload(String uri) override {
    (void)uri;
    return false;
  }

  bool canRaw(String uri) override {
    return uri == "/api/control" || uri == "/api/client-playlist" || uri == "/api/client-pattern";
  }

  bool handle(WebServer& webServer, HTTPMethod method, String uri) override {
    (void)webServer;
    if (!canHandle(method, uri)) return false;
    if (uri == "/api/client-pattern") handleClientPatternPost();
    else if (uri == "/api/client-playlist") handleClientPlaylistPost();
    else handleControlPost();
    return true;
  }

  void raw(WebServer& webServer, String uri, HTTPRaw& rawBody) override {
    (void)webServer;
    if (canRaw(uri)) handleControlRaw(rawBody);
  }
};

// Sound-level fallback for a Studio that cannot use the bridge WebSocket
// (capability soundLevels, about 10 Hz). Same bounded raw-body style as
// /api/control, with a 64-byte cap. It is reachable as /api/exact/v1/sound/levels,
// where the card-id and boot-id guard runs first, and under the same exact-origin
// CORS as every write. No owner capability and no touch (THINKING.md 2026-11-23):
// the levels live in RAM for 300 ms and change no stored state.
void handleSoundLevelsRaw(HTTPRaw& raw) {
  if (raw.status == RAW_START) {
    soundLevelsRequestBodyLength = 0;
    soundLevelsRequestBodyReady = false;
    soundLevelsRequestBodyRejected = false;
    if (server.clientContentLength() > LW_MAX_SOUND_LEVELS_BODY_BYTES) {
      soundLevelsRequestBodyRejected = true;
      sendCors();
      server.send(413, "application/json", "{\"ok\":false,\"error\":\"sound levels request too large\"}");
      server.client().stop();
    }
    return;
  }
  if (raw.status == RAW_WRITE) {
    if (soundLevelsRequestBodyRejected) return;
    if (soundLevelsRequestBodyLength + raw.currentSize > LW_MAX_SOUND_LEVELS_BODY_BYTES) {
      soundLevelsRequestBodyRejected = true;
      sendCors();
      server.send(413, "application/json", "{\"ok\":false,\"error\":\"sound levels request too large\"}");
      server.client().stop();
      return;
    }
    memcpy(soundLevelsRequestBody + soundLevelsRequestBodyLength, raw.buf, raw.currentSize);
    soundLevelsRequestBodyLength += raw.currentSize;
    return;
  }
  if (raw.status == RAW_END) {
    if (soundLevelsRequestBodyRejected) return;
    soundLevelsRequestBody[soundLevelsRequestBodyLength] = 0;
    soundLevelsRequestBodyReady = true;
    return;
  }
  if (raw.status == RAW_ABORTED) {
    soundLevelsRequestBodyLength = 0;
    soundLevelsRequestBodyReady = false;
    soundLevelsRequestBodyRejected = false;
  }
}

void handleSoundLevelsPost() {
  sendCors();
  const bool usable = soundLevelsRequestBodyReady && !soundLevelsRequestBodyRejected;
  const size_t length = soundLevelsRequestBodyLength;
  soundLevelsRequestBodyReady = false;
  soundLevelsRequestBodyLength = 0;
  uint8_t levels[3] = {0, 0, 0};
  if (!usable || !lightweaver::soundLevelsParseJson(
          reinterpret_cast<const char*>(soundLevelsRequestBody), length, levels)) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"levels must be {\\\"l\\\":[bass,mid,hi]} with whole numbers 0 to 255\"}");
    return;
  }
  lightweaver::soundLevels().accept(levels[0], levels[1], levels[2], millis());
  server.send(200, "application/json", "{\"ok\":true}");
}

class BoundedSoundLevelsRequestHandler final : public RequestHandler {
 public:
  bool canHandle(HTTPMethod method, String uri) override {
    return method == HTTP_POST && uri == "/api/sound/levels";
  }
  bool canUpload(String uri) override {
    (void)uri;
    return false;
  }
  bool canRaw(String uri) override { return uri == "/api/sound/levels"; }
  bool handle(WebServer& webServer, HTTPMethod method, String uri) override {
    (void)webServer;
    if (!canHandle(method, uri)) return false;
    handleSoundLevelsPost();
    return true;
  }
  void raw(WebServer& webServer, String uri, HTTPRaw& rawBody) override {
    (void)webServer;
    if (canRaw(uri)) handleSoundLevelsRaw(rawBody);
  }
};

void appendTargetedZoneControlAcknowledgement(JsonDocument& out, const String& zoneTarget) {
  if (zoneTarget.length() == 0) return;

  JsonDocument zonesDoc(lwPsramJsonAllocator());
  if (deserializeJson(zonesDoc, runtimeZonesJson())) return;
  JsonArray zones = zonesDoc["zones"].as<JsonArray>();
  for (JsonObject zone : zones) {
    if (String(zone["id"] | "") != zoneTarget) continue;
    out["speed"] = zone["speed"];
    out["hueShift"] = zone["hueShift"];
    out["hue"] = zone["customHue"];
    out["saturation"] = zone["customSaturation"];
    return;
  }
}

// Playlist verb ("play"|"pause"|"next"|"previous"): independent of the
// pattern/zone control transaction in handleControlPost. It steps the
// project's own playlist.entries, never a direct pattern selection, so it
// never touches the operationScope/prepared-selection machinery that keys off
// patternId/next/previous. It lives outside handleControlPost so the control
// handler's own contract (reject before any revision advance) stays readable
// as one function; the caller has already passed the playback gate.
static void handlePlaylistControl(JsonDocument& doc) {
  String verb = controlString(doc, "playlist");
  bool ok;
  if (verb == "play") ok = runtimePlaylistPlay();
  else if (verb == "pause") ok = runtimePlaylistPause();
  else if (verb == "next") ok = runtimePlaylistNext();
  else if (verb == "previous") ok = runtimePlaylistPrevious();
  else {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid playlist verb\"}");
    return;
  }
  if (!ok) {
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"playlist not configured or unavailable\"}");
    return;
  }
  JsonDocument out;
  out["ok"] = true;
  out["cardId"] = runtimeCardId();
  out["stateRevision"] = runtimeAdvanceStateRevision();
  String body;
  serializeJson(out, body);
  // Splice the playlist status object in directly (same tail-append
  // pattern handleStatus() uses) rather than round-tripping it through a
  // second JsonDocument.
  int lastBrace = body.lastIndexOf('}');
  if (lastBrace > 0) {
    body = body.substring(0, lastBrace) + ",\"playlist\":" + runtimePlaylistStatusJson() + "}";
  }
  server.send(200, "application/json", body);
  return;
}

bool matchesLookTuningSession(JsonObjectConst target, const String& patternId) {
  return runtimeLookTuningAvailable() && target["expectedBootId"].is<const char*>() &&
      target["expectedBootId"].as<String>() == runtimeBootId() &&
      target["session"].is<uint32_t>() &&
      target["session"].as<uint32_t>() == runtimeLookTuningSession() &&
      patternId == runtimeCurrentPatternId();
}

void handleLookTuningControl(JsonObjectConst request) {
  if (request.size() != 5 || !request["patternId"].is<const char*>() ||
      !request["expectedCardId"].is<const char*>()) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid tuning envelope\"}");
    return;
  }
  const String patternId = request["patternId"].as<String>();
  if (request["expectedCardId"].as<String>() != runtimeCardId() ||
      !matchesLookTuningSession(request, patternId)) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"the active look changed\"}");
    return;
  }
  LookTuning next = runtimeLookTuning();
  JsonObjectConst changes = request["changes"].as<JsonObjectConst>();
  if (!patchLookTuning(changes, next) ||
      (!runtimeLookTuningMotionAvailable() &&
       (changes["speedScale"].is<float>() || changes["hueOffset"].is<int>()))) {
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"unsupported look adjustment\"}");
    return;
  }
  const auto scope = ProvisioningOutputScope::AllOutputs;
  if (!runtimeAffectedOutputCount("", false, scope) || !runtimeSetLookTuning(next)) {
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"look tuning is unavailable\"}");
    return;
  }
  JsonDocument out;
  out["ok"] = true;
  out["cardId"] = runtimeCardId();
  out["bootId"] = runtimeBootId();
  out["stateRevision"] = runtimeAdvanceStateRevision();
  runtimeWriteLookTuning(out["lookTuning"].to<JsonObject>());
  String body;
  serializeJson(out, body);
  server.send(200, "application/json", body);
}

void handleControlPost() {
  sendCors();
  if (!provisioningControlAdmitted(runtimePlaybackReady())) {
    controlRequestBodyReady = false;
    controlRequestBodyLength = 0;
    JsonDocument rejected;
    rejected["ok"] = false;
    rejected["error"] = "card is not ready for runtime control";
    rejected["cardId"] = runtimeCardId();
    rejected["bootId"] = runtimeBootId();
    rejected["runtimePhase"] = runtimeProvisioningPhase();
    rejected["commandReady"] = false;
    String body;
    serializeJson(rejected, body);
    server.send(423, "application/json", body);
    return;
  }
  JsonDocument doc;
  if (!controlRequestBodyReady || controlRequestBodyRejected) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"control request body unavailable\"}");
    return;
  }
  if (controlRequestBodyLength > 0) {
    DeserializationError err = deserializeJson(doc, controlRequestBody, controlRequestBodyLength);
    controlRequestBodyReady = false;
    controlRequestBodyLength = 0;
    if (err) {
      server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + err.c_str() + "\"}");
      return;
    }
  } else {
    controlRequestBodyReady = false;
  }
  if (server.header("Origin") == "https://light.mandalacodes.com") {
    bool valid = doc.is<JsonObject>() && server.args() == 0;
    for (JsonPair field : doc.as<JsonObject>()) {
      const String key = field.key().c_str();
      if (key != "on" && key != "blackout" && key != "syncZones" && key != "brightness" && key != "patternId" && key != "playlist" &&
          key != "zone" && key != "speed" && key != "hueShift" && key != "hue" &&
          key != "saturation" && key != "expectedCardId" && key != "expectedRevision" &&
          key != "lookTuning") valid = false;
    }
    if (!valid) { server.send(403, "application/json", "{\"ok\":false,\"error\":\"client control unavailable\"}"); return; }
  }
  if (!doc["lookTuning"].isNull()) {
    if (doc.size() != 1 || server.args() != 0) {
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"send the tuning patch on its own\"}");
      return;
    }
    handleLookTuningControl(doc["lookTuning"].as<JsonObjectConst>());
    return;
  }
  if (hasControlField(doc, "armNative")) {
    if (!nativeArmEnvelopeValid(doc.as<JsonVariantConst>())) {
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"armNative requires only a zone id and a boolean armNative\"}");
      return;
    }
    const String zoneId = controlString(doc, "zone");
    const bool armed = doc["armNative"].as<bool>();
    if (!runtimeCanArmNativeZone(zoneId, armed)) {
      server.send(422, "application/json", "{\"ok\":false,\"error\":\"native arm refused: provisional zone and dim explicit current limit required\"}");
      return;
    }
    const uint8_t affectedCount = runtimeAffectedOutputCount(
        zoneId, false, ProvisioningOutputScope::SelectedZones);
    if (affectedCount == 0) {
      server.send(422, "application/json", "{\"ok\":false,\"error\":\"command affects zero outputs\"}");
      return;
    }
    stopLightweaverHttpFrameStream();
    runtimeCancelStream();
    runtimeArmNativeZone(zoneId, armed);
    JsonDocument out;
    out["ok"] = true;
    out["cardId"] = runtimeCardId();
    out["bootId"] = runtimeBootId();
    out["stateRevision"] = runtimeAdvanceStateRevision();
    out["zone"] = zoneId;
    out["armNative"] = armed;
    out["nativeZoneArmed"] = runtimeNativeZoneArmed(zoneId);
    out["nativeRenderArmed"] = runtimeNativeRenderArmed();
    out["nativeFadeScale"] = runtimeNativeFadeScale();
    out["streaming"] = runtimeIsStreaming();
    out["blackout"] = runtimeIsBlackedOut();
    out["maxMilliamps"] = runtimeConfigPtr->maxMilliamps;
    out["zoneBrightness"] = runtimeGetBrightnessZ(zoneId);
    out["affectedOutputCount"] = affectedCount;
    out["affectedOutputScope"] = "selected-zones";
    JsonArray affected = out["affectedOutputs"].to<JsonArray>();
    for (uint8_t i = 0; i < affectedCount; i++)
      affected.add(runtimeAffectedOutputId(
          zoneId, false, ProvisioningOutputScope::SelectedZones, i));
    String body;
    serializeJson(out, body);
    server.send(200, "application/json", body);
    return;
  }
  if (hasControlField(doc, "playlist")) {
    handlePlaylistControl(doc);
    return;
  }
  // Optional `zone` field targets a single zone. Empty / missing = broadcast
  // (under sync rules — see runtime API). Visitors using the basic page never
  // send `zone`; the designer surface does.
  String zoneTarget = hasControlField(doc, "zone") ? controlString(doc, "zone") : String("");
  if (!runtimeControlTargetExists(zoneTarget)) {
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"unknown zone\"}");
    return;
  }
  bool syncZonesRequested = hasControlField(doc, "syncZones");
  bool currentSyncZones = runtimeGetSyncZones();
  bool effectiveSyncZones = syncZonesRequested
      ? controlBool(doc, "syncZones")
      : currentSyncZones;
  bool syncStateChanged = syncZonesRequested && effectiveSyncZones != currentSyncZones;
  bool colorOrderRequested = hasControlField(doc, "colorOrder");
  if (colorOrderRequested &&
      !runtimeCanSetLedColorOrder(controlString(doc, "colorOrder"))) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid color order\"}");
    return;
  }
  const bool outputCalibrationRequested = hasControlField(doc, "outputCalibration");
  OutputColorConfig requestedOutputCalibration;
  const char* outputCalibrationErrorPath = nullptr;
  const char* outputCalibrationErrorReason = nullptr;
  if (outputCalibrationRequested && !parseTransientOutputCalibration(
          doc["outputCalibration"], requestedOutputCalibration,
          outputCalibrationErrorPath, outputCalibrationErrorReason)) {
    String body = String("{\"ok\":false,\"error\":\"") +
        (outputCalibrationErrorPath ? outputCalibrationErrorPath : "invalid output calibration") +
        " ";
    body += outputCalibrationErrorReason ? outputCalibrationErrorReason : "invalid";
    body += "\"}";
    server.send(400, "application/json", body);
    return;
  }
  const bool breatheSettingsRequested = hasControlField(doc, "breatheLowerPct") ||
      hasControlField(doc, "breatheUpperPct") || hasControlField(doc, "breatheCycleSeconds");
  int requestedBreatheLower = runtimeGetBreatheLowerPctZ(zoneTarget);
  int requestedBreatheUpper = runtimeGetBreatheUpperPctZ(zoneTarget);
  int requestedBreatheCycle = runtimeGetBreatheCycleSecondsZ(zoneTarget);
  const bool breatheLowerValid = !hasControlField(doc, "breatheLowerPct") ||
      parseControlIntStrict(doc, "breatheLowerPct", requestedBreatheLower);
  const bool breatheUpperValid = !hasControlField(doc, "breatheUpperPct") ||
      parseControlIntStrict(doc, "breatheUpperPct", requestedBreatheUpper);
  const bool breatheCycleValid = !hasControlField(doc, "breatheCycleSeconds") ||
      parseControlIntStrict(doc, "breatheCycleSeconds", requestedBreatheCycle);
  if (breatheSettingsRequested &&
      (!breatheLowerValid || !breatheUpperValid || !breatheCycleValid ||
       requestedBreatheLower < 0 || requestedBreatheLower > 100 ||
       requestedBreatheUpper < requestedBreatheLower || requestedBreatheUpper > 100 ||
       requestedBreatheCycle < 4 || requestedBreatheCycle > 30)) {
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"invalid breathe settings\"}");
    return;
  }
  bool hasRevision = hasControlField(doc, "revision");
  uint32_t confirmedRevision = 0;
  if (hasRevision) {
    if (!doc["revision"].is<uint32_t>()) {
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"revision out of range\"}");
      return;
    }
    confirmedRevision = doc["revision"].as<uint32_t>();
  }
  bool patternRequested = hasControlField(doc, "patternId");
  String confirmedPatternId = patternRequested ? controlString(doc, "patternId") : String("");
  if (patternRequested && (confirmedPatternId.length() == 0 || confirmedPatternId.length() > 64)) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"pattern id out of range\"}");
    return;
  }

  // A prepared selection can still fail during its final activation check.
  // Keep the live-only profile transactional with that selection so a failed
  // request cannot silently change the card's subsequent output.
  const bool previousOutputCalibrationActive = runtimeHasTransientOutputCalibration();
  const OutputColorConfig previousOutputCalibration =
      runtimeGetTransientOutputCalibration();

  bool nextRequested = hasControlField(doc, "next") && controlBool(doc, "next");
  bool previousRequested = hasControlField(doc, "previous") && controlBool(doc, "previous");
  uint8_t selectionRequestCount =
      uint8_t(patternRequested) + uint8_t(nextRequested) + uint8_t(previousRequested);
  if (selectionRequestCount > 1) {
    server.send(400, "application/json",
                "{\"ok\":false,\"error\":\"choose one pattern operation\"}");
    return;
  }
  bool selectionRequested = selectionRequestCount == 1;
  bool selectionPrepared = !selectionRequested;
  if (patternRequested) {
    selectionPrepared =
        runtimePreparePatternByIdZ(zoneTarget, confirmedPatternId);
  } else if (nextRequested) {
    selectionPrepared = runtimePrepareStepPattern(1);
  } else if (previousRequested) {
    selectionPrepared = runtimePrepareStepPattern(-1);
  }
  if (!selectionPrepared) {
    runtimeDiscardPreparedPatternSelection();
    JsonDocument rejected;
    rejected["ok"] = false;
    rejected["cardId"] = runtimeCardId();
    rejected["error"] = "pattern unavailable";
    rejected["stateRevision"] = runtimeStateRevision();
    String body;
    serializeJson(rejected, body);
    server.send(422, "application/json", body);
    return;
  }
  bool nextCanChange = nextRequested;
  bool previousCanChange = previousRequested;
  bool cancelStreamRequested =
      hasControlField(doc, "cancelStream") && controlBool(doc, "cancelStream");
  bool cancelStreamEffective = provisioningCancelStreamEffective(
      cancelStreamRequested, runtimeIsStreaming());
  bool patternAffectsAllOutputs = patternRequested &&
      runtimePatternAffectsAllOutputs(zoneTarget, confirmedPatternId);
  bool selectedZoneOperationRequested =
      hasControlField(doc, "brightness") ||
      hasControlField(doc, "speed") ||
      hasControlField(doc, "hueShift") ||
      hasControlField(doc, "blackout") ||
      (patternRequested && !patternAffectsAllOutputs) ||
      hasControlField(doc, "hue") ||
      hasControlField(doc, "saturation") ||
      hasControlField(doc, "breathe") ||
      hasControlField(doc, "breatheLowerPct") ||
      hasControlField(doc, "breatheUpperPct") ||
      hasControlField(doc, "breatheCycleSeconds") ||
      hasControlField(doc, "drift") ||
      hasControlField(doc, "driftMin") ||
      hasControlField(doc, "driftMax");
  ProvisioningOperationScopeInputs scopeInputs;
  scopeInputs.globalOutputs = colorOrderRequested || outputCalibrationRequested ||
      nextCanChange || previousCanChange || cancelStreamEffective || patternAffectsAllOutputs;
  scopeInputs.selectedZones = selectedZoneOperationRequested;
  scopeInputs.syncStateChanged = syncStateChanged;
  ProvisioningOutputScope operationScope = provisioningOperationScope(scopeInputs);
  if (operationScope == ProvisioningOutputScope::None) {
    runtimeDiscardPreparedPatternSelection();
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"command affects zero outputs\"}");
    return;
  }
  uint8_t preflightAffectedOutputCount = runtimeAffectedOutputCount(zoneTarget, effectiveSyncZones, operationScope);
  if (!provisioningControlAdvancesRevision(
          true, operationScope, preflightAffectedOutputCount)) {
    runtimeDiscardPreparedPatternSelection();
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"command affects zero outputs\"}");
    return;
  }

  uint32_t appliedStateRevision = runtimeStateRevision();
  bool transactionApplied = applyPreparedControlTransaction(
      selectionRequested,
      [&]() {
        if (outputCalibrationRequested) {
          runtimeSetTransientOutputCalibration(requestedOutputCalibration);
        } else {
          runtimeClearTransientOutputCalibration();
        }
        // The requested sync state is part of the selection context. A
        // whole-piece pattern must see it while committing, not only when the
        // accompanying brightness/blackout fields are applied afterward.
        if (syncZonesRequested) runtimeSetSyncZones(effectiveSyncZones);
      },
      [&]() {
        if (previousOutputCalibrationActive) {
          runtimeSetTransientOutputCalibration(previousOutputCalibration);
        } else {
          runtimeClearTransientOutputCalibration();
        }
        if (syncZonesRequested) runtimeSetSyncZones(currentSyncZones);
      },
      []() { return runtimeCommitPreparedPatternSelection(); },
      [&]() {
        if (colorOrderRequested) runtimeSetLedColorOrder(controlString(doc, "colorOrder"));
        if (hasControlField(doc, "brightness")) runtimeSetBrightnessZ(zoneTarget, controlFloat(doc, "brightness"));
        if (hasControlField(doc, "speed")) runtimeSetSpeedZ(zoneTarget, controlFloat(doc, "speed"));
        if (hasControlField(doc, "hueShift")) runtimeSetHueShiftZ(zoneTarget, controlInt(doc, "hueShift"));
        if (hasControlField(doc, "blackout")) runtimeSetBlackoutZ(zoneTarget, controlBool(doc, "blackout"));
        if (hasControlField(doc, "hue")) runtimeSetCustomHueZ(zoneTarget, uint8_t(controlInt(doc, "hue") & 0xff));
        if (hasControlField(doc, "saturation")) runtimeSetCustomSaturationZ(zoneTarget, uint8_t(controlInt(doc, "saturation") & 0xff));
        if (hasControlField(doc, "breathe")) runtimeSetCustomBreatheZ(zoneTarget, controlBool(doc, "breathe"));
        if (hasControlField(doc, "breatheLowerPct") || hasControlField(doc, "breatheUpperPct") || hasControlField(doc, "breatheCycleSeconds")) {
          runtimeSetBreatheSettingsZ(zoneTarget, uint8_t(requestedBreatheLower), uint8_t(requestedBreatheUpper), uint8_t(requestedBreatheCycle));
        }
        if (hasControlField(doc, "drift")) runtimeSetCustomDriftZ(zoneTarget, controlBool(doc, "drift"));
        if (hasControlField(doc, "driftMin") || hasControlField(doc, "driftMax")) {
          uint8_t lo = hasControlField(doc, "driftMin") ? uint8_t(controlInt(doc, "driftMin") & 0xff) : runtimeGetDriftHueMin();
          uint8_t hi = hasControlField(doc, "driftMax") ? uint8_t(controlInt(doc, "driftMax") & 0xff) : runtimeGetDriftHueMax();
          runtimeSetDriftRangeZ(zoneTarget, lo, hi);
        }
        if (cancelStreamEffective) runtimeCancelStream();
      },
      []() { return runtimeAdvanceStateRevision(); },
      appliedStateRevision);
  if (!transactionApplied) {
    runtimeDiscardPreparedPatternSelection();
    JsonDocument rejected;
    rejected["ok"] = false;
    rejected["cardId"] = runtimeCardId();
    rejected["error"] = "pattern unavailable";
    rejected["stateRevision"] = runtimeStateRevision();
    String body;
    serializeJson(rejected, body);
    server.send(422, "application/json", body);
    return;
  }
  // A manual pattern change (patternId, or the top-level next/previous look
  // step — never reached with a "playlist" key, which returned earlier
  // above) pauses the playlist: the owner's hand wins. See the contract's
  // "Any manual look change ... PAUSES the playlist" rule.
  if (selectionRequested) playlistPauseForManualChange();
  // Echo current state back
  uint8_t affectedOutputCount =
      runtimeAffectedOutputCount(zoneTarget, runtimeGetSyncZones(), operationScope);
  JsonDocument out;
  out["ok"] = true;
  out["cardId"] = runtimeCardId();
  out["stateRevision"] = appliedStateRevision;
  out["affectedOutputCount"] = affectedOutputCount;
  out["affectedOutputScope"] = operationScope == ProvisioningOutputScope::AllOutputs
      ? "all-active-outputs" : "selected-zones";
  JsonArray affectedOutputs = out["affectedOutputs"].to<JsonArray>();
  for (uint8_t index = 0; index < affectedOutputCount; index++) {
    affectedOutputs.add(runtimeAffectedOutputId(
        zoneTarget, runtimeGetSyncZones(), operationScope, index));
  }
  if (hasRevision) {
    // Backward-compatible client correlation. The independently generated
    // stateRevision above is the card-owned evidence for the applied change.
    out["revision"] = confirmedRevision;
    out["confirmedRevision"] = confirmedRevision;
  }
  if (patternRequested) {
    out["patternId"] = confirmedPatternId;
    // Card-owned readback. Unlike patternId (the accepted request), this also
    // reveals whether the selection represents a global scene or a partial
    // section edit.
    out["appliedPatternId"] = runtimeCurrentPatternId();
    JsonObject confirmedLook = out["confirmedLook"].to<JsonObject>();
    confirmedLook["patternId"] = confirmedPatternId;
    confirmedLook["zone"] = zoneTarget;
    confirmedLook["syncZones"] = runtimeGetSyncZones();
  }
  out["brightness"] = runtimeGetBrightnessZ(zoneTarget);
  out["speed"] = runtimeGetSpeed();
  out["hueShift"] = runtimeGetHueShift();
  out["blackout"] = runtimeIsBlackedOut();
  out["hue"] = runtimeGetCustomHue();
  out["saturation"] = runtimeGetCustomSaturation();
  appendTargetedZoneControlAcknowledgement(out, zoneTarget);
  out["colorOrder"] = runtimeGetLedColorOrder();
  out["outputCalibrationActive"] = runtimeHasTransientOutputCalibration();
  out["breathe"] = runtimeGetCustomBreatheZ(zoneTarget);
  out["breatheLowerPct"] = runtimeGetBreatheLowerPctZ(zoneTarget);
  out["breatheUpperPct"] = runtimeGetBreatheUpperPctZ(zoneTarget);
  out["breatheCycleSeconds"] = runtimeGetBreatheCycleSecondsZ(zoneTarget);
  out["drift"] = runtimeGetCustomDrift();
  out["driftMin"] = runtimeGetDriftHueMin();
  out["driftMax"] = runtimeGetDriftHueMax();
  String body;
  serializeJson(out, body);
  server.send(200, "application/json", body);
}

void handleRecoverLights() {
  sendCors();
  JsonDocument doc;
  if (server.hasArg("plain") && server.arg("plain").length()) {
    DeserializationError err = deserializeJson(doc, server.arg("plain"));
    if (err) {
      server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + err.c_str() + "\"}");
      return;
    }
  }
  String patternId = hasControlField(doc, "patternId") ? controlString(doc, "patternId") : String("warm-white");
  float brightness = hasControlField(doc, "brightness") ? controlFloat(doc, "brightness") : 1.0f;
  bool syncZones = hasControlField(doc, "syncZones") ? controlBool(doc, "syncZones") : true;
  WiringSafetyStatus safety = getRuntimeWiringSafetyStatus();
  bool candidateWasActive = safety.candidateState == WIRING_CANDIDATE_BOOTING ||
                            safety.candidateState == WIRING_CANDIDATE_AWAITING_CONFIRMATION;
  bool restartRequired = candidateWasActive || safety.discoveryActive;
  if (restartRequired) {
    String armMessage;
    if (!armRuntimeRecoveryAfterRestart(armMessage)) {
      server.send(409, "application/json", String("{\"ok\":false,\"error\":\"") + armMessage + "\"}");
      return;
    }
  }
  if (safety.hasCandidate) {
    String rollbackMessage;
    if (!runtimeRollbackWiringCandidate(safety.activationId, rollbackMessage)) {
      if (restartRequired) {
        String clearMessage;
        clearRuntimeRecoveryAfterRestart(clearMessage);
      }
      server.send(409, "application/json", String("{\"ok\":false,\"error\":\"") + rollbackMessage + "\"}");
      return;
    }
    if (candidateWasActive) {
      server.send(200, "application/json", "{\"ok\":true,\"accepted\":true,\"rolledBack\":true,\"recoveryPending\":true,\"rebooting\":true,\"nextStep\":\"reconnect-to-recovered-card\"}");
      delay(250);
      ESP.restart();
      return;
    }
  }
  String discoveryMessage;
  if (safety.discoveryActive) {
    if (!runtimeStopSafeDiscovery(discoveryMessage)) {
      String clearMessage;
      clearRuntimeRecoveryAfterRestart(clearMessage);
      server.send(409, "application/json", String("{\"ok\":false,\"error\":\"") + discoveryMessage + "\"}");
      return;
    }
    server.send(200, "application/json", "{\"ok\":true,\"accepted\":true,\"discoveryStopped\":true,\"recoveryPending\":true,\"rebooting\":true,\"nextStep\":\"reconnect-to-recovered-card\"}");
    delay(250);
    ESP.restart();
    return;
  }
  server.send(200, "application/json", runtimeRecoverLights(patternId, brightness, syncZones));
}

void handleIdentify() {
  sendCors();
  if (!provisioningControlAdmitted(runtimePlaybackReady())) {
    JsonDocument rejected;
    rejected["ok"] = false;
    rejected["error"] = "runtime is not ready for output commands";
    rejected["cardId"] = runtimeCardId();
    rejected["bootId"] = runtimeBootId();
    rejected["runtimePhase"] = runtimeProvisioningPhase();
    rejected["commandReady"] = false;
    String body;
    serializeJson(rejected, body);
    server.send(423, "application/json", body);
    return;
  }
  runtimeTriggerIdentify();
  server.send(200, "application/json", "{\"ok\":true}");
}

void handleZones() {
  sendCors();
  server.send(200, "application/json", runtimeZonesJson());
}

// Strict decimal parse for the frame readback query: digits only, no sign, no
// fraction, at most five digits (the pixel canvas is far below 99999).
bool parseFrameQueryNumber(const String& text, uint32_t& value) {
  if (text.length() == 0 || text.length() > 5) return false;
  value = 0;
  for (size_t i = 0; i < text.length(); i++) {
    if (text[i] < '0' || text[i] > '9') return false;
    value = value * 10 + static_cast<uint32_t>(text[i] - '0');
  }
  return true;
}

// GET /api/frame?start=&count=  -> application/octet-stream, LWF1 header plus
// count RGB triples of the logical canvas. Read-only, like /api/zones: no
// owner session. count is capped at LW_FRAME_READBACK_MAX_COUNT.
void handleFrameReadback() {
  sendCors();
  server.sendHeader("Cache-Control", "no-store");
  const uint32_t total = runtimeFrameReadbackPixelTotal();
  uint32_t start = 0;
  uint32_t count = 0;
  if (server.hasArg("start") && !parseFrameQueryNumber(server.arg("start"), start)) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"start must be a whole number\"}");
    return;
  }
  if (!server.hasArg("count")) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"count is required\"}");
    return;
  }
  if (!parseFrameQueryNumber(server.arg("count"), count) || count == 0) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"count must be a whole number of at least 1\"}");
    return;
  }
  if (count > LW_FRAME_READBACK_MAX_COUNT) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"count is at most 2048\"}");
    return;
  }
  if (total == 0 || start + count > total) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"range exceeds the pixel total\"}");
    return;
  }
  const size_t length = LW_FRAME_READBACK_HEADER_BYTES + static_cast<size_t>(count) * 3;
  uint8_t* body = static_cast<uint8_t*>(malloc(length));
  if (!body) {
    server.send(503, "application/json", "{\"ok\":false,\"error\":\"out of memory\"}");
    return;
  }
  runtimeWriteFrameReadback(static_cast<uint16_t>(start), static_cast<uint16_t>(count), body);
  // send_P takes an explicit length, which a binary body needs (see LightweaverCardStudio.cpp).
  server.send_P(200, "application/octet-stream", reinterpret_cast<PGM_P>(body), length);
  free(body);
}

// GET  -> which ports this card can light right now.
// POST -> light ONE of them, or {"release":true} to hand the card back to the
//         sweep. Answers the owner's actual question: "is my strip on port 18?"
//
// Deliberately NOT behind provisioningControlAdmitted, unlike /api/identify and
// /api/control. Those drive an owner's configured project and must refuse a card
// that is not ready. This drives nothing but the factory beacon's own bench-safe
// slices on a card that HAS no project — refusing it here would mean the probe
// is available only on cards that never need it. runtimeBeaconPinPort itself
// refuses unless the card is in beacon mode with outputs bound, so a configured
// card cannot be steered through this path.
void handleBeaconPort() {
  sendCors();
  if (server.method() == HTTP_GET) {
    uint8_t gpios[LW_APPROVED_OUTPUT_GPIO_COUNT] = {};
    uint8_t count = 0;
    bool available = runtimeBeaconPortsAvailable(gpios, sizeof(gpios), count);
    JsonDocument doc;
    doc["ok"] = true;
    doc["available"] = available;
    doc["pixelsPerPort"] = LW_FACTORY_BEACON_PIXEL_LIMIT;
    JsonArray ports = doc["ports"].to<JsonArray>();
    for (uint8_t i = 0; i < count; i++) ports.add(gpios[i]);
    String body;
    serializeJson(doc, body);
    server.send(200, "application/json", body);
    return;
  }

  JsonDocument doc;
  if (server.hasArg("plain") && server.arg("plain").length()) {
    DeserializationError parseError = deserializeJson(doc, server.arg("plain"));
    if (parseError) {
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"beacon port body is not valid JSON\"}");
      return;
    }
  }
  if (doc["release"] | false) {
    runtimeBeaconReleasePort();
    server.send(200, "application/json", "{\"ok\":true,\"pinned\":false}");
    return;
  }
  long requested = doc["gpio"] | -1L;
  if (requested < 0 || requested > UINT8_MAX) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"beacon port requires a gpio\"}");
    return;
  }
  uint16_t litPixels = 0;
  if (!runtimeBeaconPinPort(static_cast<uint8_t>(requested), litPixels)) {
    // 409 rather than 400: the request is well formed, the card just cannot
    // drive that port right now — either it is configured (so the beacon is not
    // running) or a control has claimed the pin.
    server.send(409, "application/json",
                "{\"ok\":false,\"error\":\"this card cannot light that port right now\"}");
    return;
  }
  JsonDocument out;
  out["ok"] = true;
  out["pinned"] = true;
  out["gpio"] = requested;
  out["litPixels"] = litPixels;
  // Studio re-asserts before this lapses while its grid is open, so a closed tab
  // returns the card to advertising itself instead of sitting on one port.
  out["holdMs"] = LW_FACTORY_BEACON_PIN_HOLD_MS;
  String body;
  serializeJson(out, body);
  server.send(200, "application/json", body);
}

void handleFactoryReset() {
  sendCors();
  // Require a confirmation token in the body so this can't fire from a
  // stray click. The card-side UI types "RESET" into a confirmation field.
  if (server.hasArg("plain")) {
    JsonDocument doc;
    if (!deserializeJson(doc, server.arg("plain"))) {
      String token = String(doc["confirm"] | "");
      if (token != "RESET") {
        server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing confirmation\"}");
        return;
      }
    } else {
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing confirmation\"}");
      return;
    }
  } else {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing confirmation\"}");
    return;
  }
  FactoryResetResult result = runtimeFactoryReset();
  if (!result.accepted) {
    server.send(500, "application/json", String("{\"ok\":false,\"error\":\"") + result.message + "\"}");
    return;
  }
  server.send(202, "application/json", String("{\"ok\":true,\"accepted\":true,\"pendingVerification\":true,\"requiresReboot\":true,\"message\":\"") +
              result.message + "\"}");
  server.client().flush();
  delay(200);
  String radioMessage;
  if (!runtimeFinalizeFactoryResetRadio(radioMessage) && Serial) {
    Serial.println(radioMessage);
  }
  ESP.restart();
}

void handleResetWifi() {
  sendCors();
  runtimeMarkRestartPending();
  server.send(200, "application/json", "{\"ok\":true,\"message\":\"wiping wifi and rebooting into setup\"}");
  delay(200);
  runtimeResetWifi();
}

void handleRenamePost() {
  sendCors();
  if (!server.hasArg("plain")) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing json body\"}");
    return;
  }
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, server.arg("plain"));
  if (err) {
    server.send(400, "application/json", String("{\"ok\":false,\"error\":\"") + err.c_str() + "\"}");
    return;
  }
  String pieceName = String(doc["pieceName"] | "");
  String hostname = sanitizeHostname(String(doc["hostname"] | ""));
  String message;
  if (!runtimeRename(pieceName, hostname, message)) {
    server.send(500, "application/json", String("{\"ok\":false,\"error\":\"") + message + "\"}");
    return;
  }
  server.send(200, "application/json", String("{\"ok\":true,\"message\":\"") + message + "\",\"requiresReboot\":true}");
}

// The card's own name, separate from the project's piece name. Owner-level
// write: reachable through /api/exact/v1/card-name, where the card-id and
// boot-id guard (exactWrites) runs before this handler, and gated by the same
// exact-origin CORS allowlist as every other write. No touch or button press is
// required (THINKING.md 2026-11-23). An empty name clears it.
void handleCardNamePost() {
  sendCors();
  if (!server.hasArg("plain") || server.arg("plain").length() > 256) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing json body\"}");
    return;
  }
  JsonDocument doc;
  if (deserializeJson(doc, server.arg("plain")) || !doc.is<JsonObject>() ||
      !doc["cardName"].is<const char*>()) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"cardName must be a string\"}");
    return;
  }
  String message;
  if (!runtimeSetCardName(String(doc["cardName"].as<const char*>()), message)) {
    const bool invalid = message.startsWith("card name must");
    server.send(invalid ? 400 : 500, "application/json",
                String("{\"ok\":false,\"error\":\"") + message + "\"}");
    return;
  }
  JsonDocument response;
  response["ok"] = true;
  response["cardName"] = runtimeCardName();
  response["cardId"] = runtimeCardId();
  response["bootId"] = runtimeBootId();
  response["message"] = message;
  String body;
  serializeJson(response, body);
  server.send(200, "application/json", body);
}

// Clear the saved project WITHOUT touching WiFi or the owner's rename — the
// "clear temporary setup" Studio offers on a bench-discovery card (findings
// 2026-08-06 #1/#5b). Same confirmation-token shape as handleFactoryReset so
// a stray click cannot fire it; the token differs so one memorized string
// cannot trigger both. Unauthenticated like every control endpoint — the
// deliberate whoever-is-on-the-WiFi trust model (THINKING.md 2026-06-16) —
// which is why the explicit token and exact-origin CORS both stay mandatory.
void handleClearProject() {
  sendCors();
  if (!server.hasArg("plain")) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing confirmation\"}");
    return;
  }
  JsonDocument doc;
  if (deserializeJson(doc, server.arg("plain"))) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing confirmation\"}");
    return;
  }
  String token = String(doc["confirm"] | "");
  if (token != "CLEAR") {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing confirmation\"}");
    return;
  }
  String message;
  if (!runtimeClearProject(message)) {
    server.send(500, "application/json", String("{\"ok\":false,\"error\":\"") + message + "\"}");
    return;
  }
  server.send(202, "application/json", String("{\"ok\":true,\"accepted\":true,\"wifiPreserved\":true,\"requiresReboot\":true,\"message\":\"") +
              message + "\"}");
  server.client().flush();
  delay(200);
  ESP.restart();
}

void handleFirmwareInfo() {
  sendCors();
  // The bridge protocol version belongs to the card page's bridge script
  // (this file), not the runtime — splice it into the runtime info JSON so
  // Studio can gate v1 features (frame streaming) on what the card actually
  // serves, even before a bridge handshake.
  String info = runtimeFirmwareInfo();
  // Locate the top-level opening brace robustly: skip any leading whitespace
  // (and a UTF-8 BOM) instead of trusting the payload to start at '{'.
  unsigned int brace = 0;
  while (brace < info.length()) {
    char c = info[brace];
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n' ||
        uint8_t(c) == 0xEF || uint8_t(c) == 0xBB || uint8_t(c) == 0xBF) { brace++; continue; }
    break;
  }
  if (brace < info.length() && info[brace] == '{') {
    String injected;
    if (info.indexOf("\"bridgeVersion\"") < 0) {
      injected += "\"bridgeVersion\":" + String(LW_BRIDGE_VERSION) + ",";
    }
    if (info.indexOf("\"recipeCapabilities\"") < 0) {
      injected += "\"recipeCapabilities\":" + runtimeRecipeCapabilities() + ",";
    }
    // Same power honesty as /api/status, on the endpoint Studio reads before
    // any bridge handshake — a commissioning screen can warn about a defaulted
    // current ceiling without waiting for a status poll.
    if (info.indexOf("\"maxMilliampsSource\"") < 0) {
      injected += "\"maxMilliamps\":" + String(runtimeConfigPtr->maxMilliamps) + ",";
      injected += String("\"maxMilliampsSource\":\"") +
                  (runtimeConfigPtr->maxMilliampsExplicit ? "config" : "default") + "\",";
    }
    if (injected.length()) {
      info = info.substring(0, brace + 1) + injected + info.substring(brace + 1);
    }
  }
  JsonDocument capabilitiesInfo(lwPsramJsonAllocator());
  if (!deserializeJson(capabilitiesInfo, info) && capabilitiesInfo.is<JsonObject>()) {
    capabilitiesInfo["capabilities"]["sequenceMedia"]["version"] = LW_SEQUENCE_MEDIA_VERSION;
    capabilitiesInfo["capabilities"]["sequenceMedia"]["maxBytes"] = LW_SEQUENCE_MEDIA_MAX_BYTES;
    capabilitiesInfo["capabilities"]["sequenceMedia"]["chunkBytes"] = LW_SEQUENCE_MEDIA_CHUNK_BYTES;
    capabilitiesInfo["capabilities"]["physicalFrameOrder"]["version"] = 1;
    info = String();
    serializeJson(capabilitiesInfo, info);
  }
  server.send(200, "application/json", info);
}

void handleClientPlaylistGet() {
  sendCors();
  JsonDocument doc(lwPsramJsonAllocator());
  deserializeJson(doc, clientPlaylistJson(*runtimeConfigPtr));
  doc["ok"] = true;
  doc["cardId"] = runtimeCardId();
  doc["revision"] = clientPlaylistRevision(*runtimeConfigPtr);
  sendJsonDocument(200, doc);
}
void handleClientPlaylistPost() {
  sendCors();
  JsonDocument doc(lwPsramJsonAllocator());
  const bool parsed = controlRequestBodyReady && !controlRequestBodyRejected &&
      !deserializeJson(doc, controlRequestBody, controlRequestBodyLength);
  controlRequestBodyReady = false;
  controlRequestBodyLength = 0;
  if (!parsed || !doc.is<JsonObject>() || doc.size() != 5) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid playlist envelope\"}"); return;
  }
  if (!runtimeCommandReady() || !runtimePlaybackReady() || lightweaverFirmwareBootProbationActive()) {
    server.send(423, "application/json", "{\"ok\":false,\"error\":\"card not ready\"}"); return;
  }
  if (doc["expectedCardId"].as<String>() != runtimeCardId() ||
      doc["expectedRevision"].as<String>() != clientPlaylistRevision(*runtimeConfigPtr)) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"card or playlist revision changed\"}"); return;
  }
  doc.remove("expectedCardId"); doc.remove("expectedRevision");
  String message;
  if (!saveClientPlaylist(doc.as<JsonVariantConst>(), *runtimeConfigPtr, message)) {
    JsonDocument error(lwPsramJsonAllocator()); error["ok"] = false; error["error"] = message;
    String body; serializeJson(error, body); server.send(422, "application/json", body); return;
  }
  // Saving a schedule pauses playback. A separate explicit Play starts at a
  // fresh dwell; no old index or deadline is applied to the reordered entries.
  playlistPauseForManualChange();
  runtimeAdvanceStateRevision();
  handleClientPlaylistGet();
}

void sendClientPattern(const String& patternId) {
  JsonDocument doc(lwPsramJsonAllocator());
  const int index = installedClientPatternIndex(*runtimeConfigPtr, patternId);
  if (index < 0) {
    server.send(422, "application/json", "{\"ok\":false,\"error\":\"unknown installed pattern\"}"); return;
  }
  doc["ok"] = true;
  doc["cardId"] = runtimeCardId();
  doc["patternId"] = patternId;
  doc["revision"] = clientPatternRevision(*runtimeConfigPtr, patternId);
  doc["lookBrightness"] = runtimeConfigPtr->looks[index].brightness;
  writeClientPatternOverrides(*runtimeConfigPtr, patternId, doc["overrides"].to<JsonObject>());
  JsonObject tuning = doc["tuning"].to<JsonObject>();
  tuning["revision"] = savedLookTuningRevision(*runtimeConfigPtr, patternId);
  encodeLookTuning(savedLookTuning(*runtimeConfigPtr, patternId), tuning["values"].to<JsonObject>());
  sendJsonDocument(200, doc);
}
void handleClientPatternGet() {
  sendCors();
  if (server.args() != 1 || !server.hasArg("patternId")) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"pattern id required\"}"); return;
  }
  sendClientPattern(server.arg("patternId"));
}
void handleClientPatternPost() {
  sendCors();
  JsonDocument doc(lwPsramJsonAllocator());
  const bool parsed = controlRequestBodyReady && !controlRequestBodyRejected &&
      !deserializeJson(doc, controlRequestBody, controlRequestBodyLength);
  controlRequestBodyReady = false; controlRequestBodyLength = 0;
  if (!parsed || !doc.is<JsonObject>() || doc.size() != 4 ||
      !doc["expectedCardId"].is<const char*>() || !doc["expectedRevision"].is<const char*>() ||
      !doc["patternId"].is<const char*>()) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid pattern envelope\"}"); return;
  }
  if (!runtimeCommandReady() || !runtimePlaybackReady() || lightweaverFirmwareBootProbationActive()) {
    server.send(423, "application/json", "{\"ok\":false,\"error\":\"card not ready\"}"); return;
  }
  const String patternId = doc["patternId"].as<String>();
  if (doc["tuning"].is<JsonObjectConst>()) {
    JsonObjectConst tuning = doc["tuning"].as<JsonObjectConst>();
    LookTuning next;
    if (tuning.size() != 3 || tuning["values"].size() != 3 || !patchLookTuning(tuning["values"], next)) {
      server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid saved tuning\"}");
      return;
    }
    if (doc["expectedCardId"].as<String>() != runtimeCardId() ||
        !matchesLookTuningSession(tuning, patternId) || runtimePlaylistPlaying() ||
        doc["expectedRevision"].as<String>() != savedLookTuningRevision(*runtimeConfigPtr, patternId) ||
        !sameLookTuning(next, runtimeLookTuning())) {
      server.send(409, "application/json", "{\"ok\":false,\"error\":\"card, playing look or tuning changed\"}");
      return;
    }
    String message;
    if (!saveLookTuning(*runtimeConfigPtr, patternId, runtimeLookTuning(), message)) {
      JsonDocument out(lwPsramJsonAllocator());
      out["ok"] = false;
      out["error"] = message;
      String body;
      serializeJson(out, body);
      server.send(422, "application/json", body);
      return;
    }
    runtimeAdvanceStateRevision();
    sendClientPattern(patternId);
    return;
  }
  if (doc["expectedCardId"].as<String>() != runtimeCardId() ||
      doc["expectedRevision"].as<String>() != clientPatternRevision(*runtimeConfigPtr, patternId) ||
      runtimeCurrentPatternId() != patternId) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"card, pattern or saved revision changed\"}"); return;
  }
  String message;
  if (!saveClientPattern(*runtimeConfigPtr, patternId, doc["changes"], message)) {
    JsonDocument error(lwPsramJsonAllocator()); error["ok"] = false; error["error"] = message;
    String body; serializeJson(error, body); server.send(422, "application/json", body); return;
  }
  runtimeAdvanceStateRevision();
  sendClientPattern(patternId);
}

void handlePatterns() {
  sendCors();
  RuntimeConfig& cfg = *runtimeConfigPtr;
  JsonDocument doc(lwPsramJsonAllocator());
  String currentPatternId = runtimeCurrentPatternId();
  int currentPatternIndex = -1;
  for (uint8_t i = 0; i < cfg.lookCount; i++) {
    if (cfg.looks[i].id == currentPatternId) {
      currentPatternIndex = i;
      break;
    }
  }
  doc["currentIndex"] = currentPatternIndex;
  doc["currentId"] = currentPatternId;
  doc["startupPatternId"] = cfg.startupLookId;
  JsonObject playlist = doc["playlist"].to<JsonObject>();
  playlist["enabled"] = cfg.playlist.enabled;
  playlist["fadeMs"] = cfg.playlist.fadeMs;
  JsonArray playlistEntries = playlist["entries"].to<JsonArray>();
  for (uint8_t i = 0; i < cfg.playlist.entryCount; i++) {
    JsonObject entry = playlistEntries.add<JsonObject>();
    entry["patternId"] = cfg.playlist.entries[i].patternId;
    entry["dwellSeconds"] = cfg.playlist.entries[i].dwellSeconds;
  }
  JsonArray arr = doc["patterns"].to<JsonArray>();
  for (uint8_t i = 0; i < cfg.lookCount; i++) {
    JsonObject p = arr.add<JsonObject>();
    p["id"] = cfg.looks[i].id;
    p["label"] = cfg.looks[i].label;
    p["mode"] = cfg.looks[i].mode;
    p["runtimePatternId"] = cfg.looks[i].preset.length() ? cfg.looks[i].preset : cfg.looks[i].id;
    p["preset"] = cfg.looks[i].preset;
    p["brightness"] = cfg.looks[i].brightness;
    writeClientPatternOverrides(cfg, cfg.looks[i].id, p["savedControls"].to<JsonObject>());
    p["savedControlsRevision"] = clientPatternRevision(cfg, cfg.looks[i].id);
    p["fadeOutMs"] = cfg.looks[i].fadeOutMs;
    p["fadeInMs"] = cfg.looks[i].fadeInMs;
    p["file"] = cfg.looks[i].file;
    p["fps"] = cfg.looks[i].fps;
    p["loop"] = cfg.looks[i].loop;
    p["sequenceBytes"] = cfg.looks[i].sequenceBytes;
    p["sequenceSha256"] = cfg.looks[i].sequenceSha256;
    if (cfg.looks[i].hasNativeRecipe) {
      lightweaver::NativeRecipe readback = cfg.looks[i].nativeRecipe;
      // v1 phases were mapped into logical framebuffer order at config load.
      // Undo that reversible mapping for card readback. Affine v2/v3 recipes
      // remain in physical order, so reverseColorJourneyPhaseSpan is a no-op.
      lightweaver::forEachReversedSegment(cfg, [&](uint16_t start, uint16_t count) {
        lightweaver::reverseColorJourneyPhaseSpan(readback, start, count);
      });
      if (!lightweaver::writeNativeRecipeJson(p["nativeRecipe"].to<JsonObject>(), readback)) {
        p.remove("nativeRecipe");
      }
    }
    const bool supportsCustomTuning = cfg.looks[i].preset == "custom-color";
    JsonObject controls = p["controls"].to<JsonObject>();
    controls["customColor"] = supportsCustomTuning;
    controls["breathe"] = supportsCustomTuning;
    controls["drift"] = supportsCustomTuning;
    JsonArray zones = p["zones"].to<JsonArray>();
    for (uint8_t zoneIndex = 0; zoneIndex < cfg.looks[i].zoneCount; zoneIndex++) {
      JsonObject z = zones.add<JsonObject>();
      z["id"] = cfg.looks[i].zones[zoneIndex].id;
      z["label"] = cfg.looks[i].zones[zoneIndex].label;
      z["patternId"] = cfg.looks[i].zones[zoneIndex].patternId;
      z["brightness"] = cfg.looks[i].zones[zoneIndex].brightness;
      z["speed"] = cfg.looks[i].zones[zoneIndex].speed;
      z["hueShift"] = cfg.looks[i].zones[zoneIndex].hueShift;
      z["customHue"] = cfg.looks[i].zones[zoneIndex].customHue;
      z["customSaturation"] = cfg.looks[i].zones[zoneIndex].customSaturation;
      z["customBreathe"] = cfg.looks[i].zones[zoneIndex].customBreathe;
      z["breatheLowerPct"] = cfg.looks[i].zones[zoneIndex].breatheLowerPct;
      z["breatheUpperPct"] = cfg.looks[i].zones[zoneIndex].breatheUpperPct;
      z["breatheCycleSeconds"] = cfg.looks[i].zones[zoneIndex].breatheCycleSeconds;
      z["customDrift"] = cfg.looks[i].zones[zoneIndex].customDrift;
      z["blackout"] = cfg.looks[i].zones[zoneIndex].blackout;
      const LookZoneConfig& lookZone = cfg.looks[i].zones[zoneIndex];
      if (lookZone.mirrorSource < cfg.zoneCount) {
        z["mirrorOf"] = cfg.zones[lookZone.mirrorSource].id;
        z["mirrorFlip"] = (lookZone.symmetryFlags & LW_ZONE_FLAG_MIRROR_FLIP) != 0;
      }
    }
  }
  sendJsonDocument(200, doc);
}

void handleCaptiveProbe() {
  server.sendHeader("Location", "/", true);
  server.send(302, "text/plain", "");
}

// Apple's Captive Network Assistant (iOS/macOS) suppresses the captive portal
// only when the probe returns exactly 200 + the "Success" body. To reliably
// POP the portal we must return a NON-Success response; a plain 200 page that
// bounces to root is the most dependable across iOS versions (redirects are
// sometimes treated as "online"). Returning "Success" here would hide the UI.
void handleCaptiveProbeApple() {
  sendCors();
  server.send(200, "text/html",
              "<!DOCTYPE html><html><head><meta http-equiv='refresh' "
              "content='0; url=/'></head><body>Lightweaver setup</body></html>");
}

void handleNotFound() {
  if (dnsServerActive) {
    server.sendHeader("Location", "/", true);
    server.send(302, "text/plain", "");
    return;
  }
  server.send(404, "text/plain", "not found");
}

// (Re)announce the mDNS responder. Used at join time and again after a WiFi
// reconnect, since the responder bound to the old association goes stale. Keeps
// the friendly <hostname>.local plus a unique MAC-suffixed instance label so
// discovery tools can tell two pieces apart even when hostnames collide.
static String lastAnnouncedHostname;

void announceMdns(const String& hostname) {
  static bool mdnsUp = false;
  lastAnnouncedHostname = hostname;
  if (mdnsUp) MDNS.end();
  mdnsUp = MDNS.begin(hostname.c_str());
  if (mdnsUp) {
    MDNS.setInstanceName(apSsid().c_str());
    MDNS.addService("http", "tcp", 80);
    // Advertise the WLED service type so the Pi proxy / Studio discovery
    // (which browses _wled._tcp) finds the card without extra configuration.
    MDNS.addService("wled", "tcp", 80);
    if (Serial) Serial.println("mDNS responder up");
  }
}

// Channel the named network was last seen on, from cached scan results.
// 0 when unknown.
uint8_t lastScanChannelForSsid(const String& ssid) {
  if (ssid.length() == 0) return 0;
  int16_t found = WiFi.scanComplete();
  if (found <= 0) return 0;
  for (int i = 0; i < found; i++) {
    if (WiFi.SSID(i) == ssid) {
      return lightweaver::normalizeWifiChannel(WiFi.channel(i));
    }
  }
  return lightweaver::kWifiChannelUnknown;
}

// Channel to raise the setup AP on so the station association that follows does
// not have to move it, from whichever source knows: cached scan results during
// commissioning, the channel persisted with the credentials on every later
// boot. See LightweaverWifiChannelPolicy.h for which wins and why.
//
// The persisted fallback is what makes this work at boot at all. Removing the
// speculative boot scan (it re-armed continuously and parked the radio
// off-channel) left the scan cache empty on every boot, so reading the cache
// alone silently returned "unknown" and the AP went up on the SDK default — the
// alignment that was supposed to prevent the migration never ran on the one
// path it was written for. Reading a remembered channel needs no scan at all.
uint8_t setupApChannelFor(const RuntimeConfig& config) {
  return lightweaver::setupApChannel(lastScanChannelForSsid(config.wifi.ssid),
                                     config.wifi.channel);
}

// The channel the current station association is sitting on, or unknown when it
// is not one the soft AP could have followed anyway.
uint8_t associatedStationChannel() {
  return lightweaver::normalizeWifiChannel(WiFi.channel());
}

bool startSetupApOnChannel(uint8_t channel) {
  String ssid = apSsid();
  bool started = channel > 0 ? WiFi.softAP(ssid.c_str(), nullptr, channel)
                             : WiFi.softAP(ssid.c_str());
  if (started) apChannel = channel;
  return started;
}

// The ESP32-S3 has one radio. When the station associates on a channel other
// than the soft AP's, the SDK drags the AP onto the station's channel and
// deauthenticates every connected phone. Because a failed join retries roughly
// every 25 seconds forever, that became a phone getting kicked off the setup
// hotspot over and over — the "Lightweaver won't stay connected" report.
// Moving the AP onto the target network's channel once, before associating,
// removes the migration entirely for this join and every retry after it.
// Usually a no-op now: startApMode already raised the AP on the remembered
// channel. It still earns its place for the commissioning join, where fresh
// scan results are better than anything that was persisted.
void alignSetupApChannel(RuntimeConfig& config) {
  if (!apRadioStarted) return;
  uint8_t channel = setupApChannelFor(config);
  if (channel == lightweaver::kWifiChannelUnknown || channel == apChannel) return;
  if (startSetupApOnChannel(channel) && Serial) {
    Serial.print("Setup AP moved to channel ");
    Serial.println(channel);
  }
}

void startApMode(RuntimeConfig& config) {
  WiFi.mode(config.wifi.ssid.length() ? WIFI_AP_STA : WIFI_AP);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(false);
  String ssid = apSsid();
  if (!apRadioStarted) {
    apRadioStarted = startSetupApOnChannel(setupApChannelFor(config));
  }
  config.wifiRuntime.connectivity.apActive = apRadioStarted;
  config.activeTransport = WIFI_TRANSPORT_AP;
  config.activeIp = apRadioStarted ? WiFi.softAPIP().toString() : String();
  config.activeHostname = "";
  // The responder used to start only on station association, so
  // lightweaver.local could not resolve on the card's own hotspot — the one
  // place the printed name is most likely to be typed.
  if (apRadioStarted) announceMdns(sanitizeHostname(config.wifi.hostname));
  if (Serial) {
    Serial.print("Lightweaver AP: ");
    Serial.print(ssid);
    Serial.print(" / ");
    Serial.println(config.activeIp);
  }

  dnsServer.setErrorReplyCode(DNSReplyCode::NoError);
  if (apRadioStarted && !dnsServerActive) {
    dnsServerActive = dnsServer.start(53, "*", WiFi.softAPIP());
  }
  if (dnsServerActive) {
    if (Serial) Serial.println("Captive DNS up");
  }
}

void ensureRecoveryAp(RuntimeConfig& config) {
  // Runtime recovery is deliberately separate from commissioning and reset:
  // keep the saved credentials/project intact while making setup reachable.
  WiFi.mode(WIFI_AP_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(false);
  if (!apRadioStarted) {
    apRadioStarted = startSetupApOnChannel(setupApChannelFor(config));
  }
  config.wifiRuntime.connectivity.apActive = apRadioStarted;
  config.activeTransport = WIFI_TRANSPORT_AP;
  config.activeIp = apRadioStarted ? WiFi.softAPIP().toString() : String();
  config.activeHostname = "";
  // Recovery is exactly when someone types the printed lightweaver.local, so
  // the responder has to be up on the AP interface as well.
  if (apRadioStarted) announceMdns(sanitizeHostname(config.wifi.hostname));
  dnsServer.setErrorReplyCode(DNSReplyCode::NoError);
  if (apRadioStarted && !dnsServerActive) {
    dnsServerActive = dnsServer.start(53, "*", WiFi.softAPIP());
  }
}

void syncWifiReadiness(const RuntimeConfig& config) {
  runtimeSetWifiTransitionPending(
      lightweaver::connectivityTransitionPending(
          config.wifiRuntime.connectivity) ||
      config.wifiRuntime.stationLinkPending);
}

bool issueStationAttempt(
    RuntimeConfig& config,
    lightweaver::ConnectivityStationAttempt attempt) {
  wifiJoinObserveEvents = false;
  wifiJoinDisconnectReason = 0;
  wifiJoinSawAssociation = false;
  config.wifiRuntime.joinDiagnostics.retry(config.wifiRuntime.connectivity.generation);
  String hostname = sanitizeHostname(config.wifi.hostname);
  WiFi.mode(config.wifiRuntime.connectivity.apActive ? WIFI_AP_STA : WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(false);
  WiFi.setHostname(hostname.c_str());
  // Only events after the station has been fenced for new credentials are
  // attributed to this physical attempt. The callback only writes atomics.
  wifiJoinObserveEvents = true;
  if (attempt == lightweaver::ConnectivityStationAttempt::Reconnect) {
    if (!WiFi.reconnect()) {
      WiFi.begin(config.wifi.ssid.c_str(), config.wifi.password.c_str());
    }
  } else if (attempt == lightweaver::ConnectivityStationAttempt::Begin) {
    WiFi.begin(config.wifi.ssid.c_str(), config.wifi.password.c_str());
  } else {
    return false;
  }
  config.wifiRuntime.attemptCount++;
  if (Serial) {
    Serial.println(
        attempt == lightweaver::ConnectivityStationAttempt::Begin
            ? "WiFi station association started"
            : "WiFi station reassociation requested");
  }
  return true;
}

void startStationAttempt(RuntimeConfig& config, uint32_t now) {
  if (issueStationAttempt(
          config, lightweaver::ConnectivityStationAttempt::Begin)) {
    config.wifiRuntime.connectivity = lightweaver::recordStationAttempt(
        config.wifiRuntime.connectivity, now);
  }
}

// generation == 0 resumes an already-proven network: association alone finishes
// the join, because no browser is waiting to acknowledge it. A non-zero
// generation is a live POST /api/wifi and runs the full witnessed handoff.
void beginStationJoin(RuntimeConfig& config, uint32_t generation) {
  if (!config.wifiRuntime.connectivity.apActive) startApMode(config);
  apTeardownScheduled = false;
  apTeardownGeneration = 0;
  apTeardownDeadlineMs = 0;
  apTeardownStationIp = "";
  config.wifiRuntime.attemptCount = 0;
  wifiJoinObserveEvents = false;
  wifiJoinDisconnectReason = 0;
  wifiJoinSawAssociation = false;
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false, false);
  uint32_t now = millis();
  config.wifiRuntime.connectivity = lightweaver::advanceConnectivity(
      config.wifiRuntime.connectivity,
      {generation == 0
           ? lightweaver::ConnectivityEvent::CredentialsResumed
           : lightweaver::ConnectivityEvent::CredentialsAccepted,
       now, generation});
  config.wifiRuntime.stationIp = "";
  config.wifiRuntime.lastError = "";
  config.wifiRuntime.joinDiagnostics.begin(config.wifiRuntime.connectivity.generation);
  config.wifiRuntime.stationLinkPending = false;
  config.activeTransport = WIFI_TRANSPORT_AP;
  config.activeIp = WiFi.softAPIP().toString();
  config.activeHostname = "";
  alignSetupApChannel(config);
  syncWifiReadiness(config);
  if (webJoinRequiresFence) {
    webJoinRequiresFence = false;
    // The web submission has changed credentials. A queued event from the old
    // station may otherwise look like evidence about the new network. The
    // STA_STOP event is the queue fence; the AP stays up throughout.
    usbWifiStationStopped = !webJoinWaitsForPriorStop &&
                            (WiFi.getMode() & WIFI_STA) == 0;
    webJoinWaitsForPriorStop = false;
    WiFi.enableSTA(false);
    wifiJoinFenceStartMs = now;
    wifiJoinFencePending = true;
  } else {
    startStationAttempt(config, now);
  }
}

void scheduleApTeardown(uint32_t generation) {
  apTeardownGeneration = generation;
  apTeardownStationIp = WiFi.localIP().toString();
  apTeardownDeadlineMs = millis() + LW_HANDOFF_RESPONSE_SETTLE_MS;
  apTeardownScheduled = true;
}

void retireSetupAp(RuntimeConfig& config) {
  if (dnsServerActive) {
    dnsServer.stop();
    dnsServerActive = false;
  }
  WiFi.softAPdisconnect(true);
  apRadioStarted = false;
  apChannel = 0;
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  config.wifiRuntime.connectivity.apActive = false;
  config.wifiRuntime.stationLinkPending = false;
  config.activeTransport = WIFI_TRANSPORT_STATION;
  config.activeIp = config.wifiRuntime.stationIp;
}

lightweaver::ConnectivityBindingResult refreshNetworkBindings(bool force) {
  bool wledReady = !force && wledRealtimeIsListening();
  bool artnetReady = !force && artnetIsListening();
  if (!wledReady) wledReady = wledRealtimeRebind();
  if (!artnetReady) artnetReady = artnetRebind();
  return {wledReady, artnetReady};
}

void processScheduledApTeardown(
    RuntimeConfig& config,
    lightweaver::ConnectivityState& state,
    uint32_t now) {
  if (!apTeardownScheduled || int32_t(now - apTeardownDeadlineMs) < 0) return;
  apTeardownScheduled = false;
  bool acknowledgeablePhase =
      state.phase == lightweaver::ConnectivityPhase::HandoffReady ||
      state.phase == lightweaver::ConnectivityPhase::HandoffAbandoned;
  bool proofStillValid =
      acknowledgeablePhase &&
      apTeardownGeneration != 0 &&
      apTeardownGeneration == state.generation &&
      WiFi.status() == WL_CONNECTED &&
      apTeardownStationIp.length() > 0 &&
      WiFi.localIP().toString() == apTeardownStationIp;
  if (proofStillValid) {
    state = lightweaver::advanceConnectivity(
        state, {lightweaver::ConnectivityEvent::StationOriginAck,
                now, apTeardownGeneration});
    retireSetupAp(config);
    syncWifiReadiness(config);
  }
  apTeardownGeneration = 0;
  apTeardownDeadlineMs = 0;
  apTeardownStationIp = "";
}

// The initial join of `generation` timed out. When that is the current USB
// attempt it is a failure the owner must hear about, and when a proven network
// was kept it is also the moment to schedule putting that network back.
// handleUsbWifi performs the restore on its next call: never from inside the
// orchestrator callback, whose returned state would overwrite the rejoin.
void noteUsbWifiJoinTimedOut(uint32_t generation) {
  if (usbWifiAttemptGeneration != generation || !usbWifiAttemptId.length()) return;
  usbWifiObserveDisconnects = false;
  usbWifiJoinFailed = true;
  if (lightweaver::wifiFallbackStep(usbWifiFallbackKept, false, true) ==
      lightweaver::WifiFallbackStep::Restore) {
    usbWifiRollbackPending = true;
  }
}

void applyStationAssociation(RuntimeConfig& config, const String& stationIp) {
  wifiJoinObserveEvents = false;
  wifiJoinDisconnectReason = 0;
  wifiJoinSawAssociation = false;
  config.wifiRuntime.joinDiagnostics.succeed(config.wifiRuntime.connectivity.generation);
  usbWifiObserveDisconnects = false;
  if (usbWifiAttemptId.length() &&
      usbWifiAttemptGeneration == config.wifiRuntime.connectivity.generation) {
    // The same USB attempt can succeed on an automatic retry after its first
    // join timed out. Keep its identity, but retire the now-stale failure.
    usbWifiJoinFailed = false;
    usbWifiDisconnectReason = 0;
    // The new network answered: the one it replaced is no longer needed.
    if (usbWifiFallbackKept) {
      discardPreviousWifiCredentials();
      usbWifiFallbackKept = false;
      usbWifiRollbackPending = false;
    }
  }
  config.wifiRuntime.stationIp = stationIp;
  config.wifiRuntime.lastError = "";
  config.wifiRuntime.stationLinkPending = false;
  WiFi.setAutoReconnect(false);
  config.activeTransport = WIFI_TRANSPORT_STATION;
  config.activeIp = config.wifiRuntime.stationIp;
  config.activeHostname = sanitizeHostname(config.wifi.hostname);
  announceMdns(config.activeHostname);
  if (Serial) {
    Serial.print("WiFi station associated at ");
    Serial.println(config.wifiRuntime.stationIp);
  }
}

class WebConnectivityHardwareAdapter {
 public:
  WebConnectivityHardwareAdapter(RuntimeConfig& config, const String& stationIp)
      : config_(config), stationIp_(stationIp) {}

  void stationLost(bool preAck) {
    wifiJoinObserveEvents = false;
    config_.wifiRuntime.joinDiagnostics.linkLost(config_.wifiRuntime.connectivity.generation);
    config_.wifiRuntime.stationLinkPending = false;
    config_.wifiRuntime.stationIp = "";
    config_.wifiRuntime.lastError = "station connection lost";
    config_.activeHostname = "";
    if (preAck) {
      config_.activeTransport = WIFI_TRANSPORT_AP;
      config_.activeIp = WiFi.softAPIP().toString();
    } else {
      config_.activeIp = "";
    }
  }

  void stationAssociated() {
    applyStationAssociation(config_, stationIp_);
  }

  lightweaver::ConnectivityBindingResult refreshNetworkBindings(bool force) {
    return ::refreshNetworkBindings(force);
  }

  void initialJoinTimedOut() {
    wifiJoinObserveEvents = false;
    config_.wifiRuntime.joinDiagnostics.timeout(config_.wifiRuntime.connectivity.generation);
    noteUsbWifiJoinTimedOut(config_.wifiRuntime.connectivity.generation);
    WiFi.disconnect(false, false);
    config_.wifiRuntime.stationIp = "";
    config_.wifiRuntime.lastError =
        strcmp(config_.wifiRuntime.joinDiagnostics.failureStage, "ip") == 0
            ? "router did not assign an IP address"
            : "station association timed out";
    config_.wifiRuntime.stationLinkPending = false;
  }

  lightweaver::ConnectivityApResult ensureSetupAp() {
    startApMode(config_);
    return {apRadioStarted, dnsServerActive};
  }

  lightweaver::ConnectivityApResult ensureRecoveryAp() {
    ::ensureRecoveryAp(config_);
    return {apRadioStarted, dnsServerActive};
  }

  void retireSetupAp(bool) {
    ::retireSetupAp(config_);
  }

  bool issueStationAttempt(
      lightweaver::ConnectivityStationAttempt attempt) {
    return ::issueStationAttempt(config_, attempt);
  }

  void setReadinessPending(bool pending) {
    runtimeSetWifiTransitionPending(
        pending || config_.wifiRuntime.stationLinkPending);
  }

 private:
  RuntimeConfig& config_;
  String stationIp_;
};

void maintainConnectivity() {
  if (!runtimeConfigPtr) return;
  RuntimeConfig& cfg = *runtimeConfigPtr;
  lightweaver::ConnectivityState& state = cfg.wifiRuntime.connectivity;
  uint32_t now = millis();

  if (wifiJoinFencePending) {
    if (usbWifiStationStopped) {
      wifiJoinFencePending = false;
      startStationAttempt(cfg, now);
    } else if (uint32_t(now - wifiJoinFenceStartMs) > 2000) {
      wifiJoinFencePending = false;
      wifiJoinObserveEvents = false;
      cfg.wifiRuntime.joinDiagnostics.stationStartFailed(state.generation);
      cfg.wifiRuntime.lastError = "station restart could not be confirmed";
      state.phase = lightweaver::ConnectivityPhase::SetupAp;
      state.phaseStartedMs = now;
      state.lastAttemptMs = now;
      syncWifiReadiness(cfg);
    }
    return;
  }

  processScheduledApTeardown(cfg, state, now);
  if (apTeardownScheduled) return;

  static uint32_t lastPollMs = 0;
  if (uint32_t(now - lastPollMs) < 250) return;
  lastPollMs = now;

  if (wifiJoinSawAssociation.exchange(false)) {
    cfg.wifiRuntime.joinDiagnostics.associated(state.generation);
  }
  const uint16_t observedReason = wifiJoinDisconnectReason.exchange(0);
  if (observedReason) {
    cfg.wifiRuntime.joinDiagnostics.disconnect(state.generation, observedReason);
  }

  bool connected = WiFi.status() == WL_CONNECTED;
  String currentStationIp = connected ? WiFi.localIP().toString() : String();
  bool stationReady = connected && currentStationIp.length() > 0 &&
      currentStationIp != "0.0.0.0";
  lightweaver::ConnectivityObservation observed{
      now,
      stationReady,
      stationReady && state.phase == lightweaver::ConnectivityPhase::Station &&
          currentStationIp != cfg.wifiRuntime.stationIp,
      apRadioStarted && dnsServerActive,
      apRadioStarted && WiFi.softAPgetStationNum() > 0,
  };
  WebConnectivityHardwareAdapter hardware(cfg, currentStationIp);
  state = lightweaver::runConnectivityOrchestrator(
      state, observed, hardware);

  // Credentials that carried the card all the way to Station are proven. Later
  // boots resume straight onto that network instead of re-opening a handoff no
  // browser is present to acknowledge. The association's channel is recorded
  // with them so the next boot can raise the setup hotspot there directly and
  // the SDK never has to drag the AP across channels — the migration that
  // deauthenticates every phone on it. If the router has moved since, this is
  // where the new channel gets written back. Cheap: this no-ops once the flag
  // is set and the channel still matches.
  if (state.phase == lightweaver::ConnectivityPhase::Station) {
    markWifiCredentialsProven(cfg, associatedStationChannel());
  }
}

void writeUsbWifiStatus(JsonDocument& response) {
  const auto& cfg = *runtimeConfigPtr;
  const auto& state = cfg.wifiRuntime.connectivity;
  const char* phase = "setup-ap";
  switch (state.phase) {
    case lightweaver::ConnectivityPhase::Joining: phase = "joining"; break;
    case lightweaver::ConnectivityPhase::HandoffReady: phase = "handoff-ready"; break;
    case lightweaver::ConnectivityPhase::HandoffAbandoned: phase = "handoff-abandoned"; break;
    case lightweaver::ConnectivityPhase::Station: phase = "station"; break;
    case lightweaver::ConnectivityPhase::Reconnecting: phase = "reconnecting"; break;
    case lightweaver::ConnectivityPhase::RecoveryAp: phase = "recovery-ap"; break;
    default: break;
  }
  response["attemptId"] = usbWifiAttemptId;
  auto wifi = response["wifi"].to<JsonObject>();
  wifi["transition"] = usbWifiJoinStartAt ? "joining" : phase;
  wifi["stationIp"] = cfg.wifiRuntime.stationIp;
  wifi["handoffGeneration"] = usbWifiAttemptId.length() ? usbWifiAttemptGeneration : state.generation;
  wifi["apActive"] = state.apActive;
  wifi["transitionPending"] = usbWifiJoinStartAt || lightweaver::connectivityTransitionPending(state);
  wifi["networkBindingsPending"] = state.networkBindingsPending;
  wifi["joinFailed"] = usbWifiJoinFailed;
  // True once a failed USB change put the previous, proven network back.
  wifi["previousRestored"] = usbWifiPreviousRestored;
  wifi["lastError"] = cfg.wifiRuntime.lastError;
  wifi["failureStage"] = cfg.wifiRuntime.joinDiagnostics.failureStage;
  wifi["driverReason"] = usbWifiJoinFailed ? uint16_t(usbWifiDisconnectReason) : 0;
  wifi["failureReason"] = usbWifiJoinFailed
      ? lightweaver::usbWifiFailureReason(usbWifiDisconnectReason.load()) : "";
}

void writeUsbWifiScan(JsonDocument& response, bool refresh) {
  int16_t found = WiFi.scanComplete();
  if (refresh && found >= 0) { WiFi.scanDelete(); lastScanStartMs = 0; found = WIFI_SCAN_FAILED; }
  auto networks = response["networks"].to<JsonArray>();
  if (found < 0) {
    if (found != WIFI_SCAN_RUNNING &&
        (!lastScanStartMs || uint32_t(millis()-lastScanStartMs) >= LW_WIFI_SCAN_RETRY_MS)) {
      lastScanStartMs = millis() ? millis() : 1;
      WiFi.scanNetworks(true, false);
    }
    response["scanning"] = true;
    return;
  }
  response["scanning"] = false;
  int entries[LW_WIFI_SCAN_MAX_NETWORKS];
  int count = 0;
  for (int i=0;i<found;i++) {
    String ssid = WiFi.SSID(i);
    if (!ssid.length()) continue;
    int duplicate = -1;
    for (int j=0;j<count;j++) if (WiFi.SSID(entries[j]) == ssid) { duplicate=j; break; }
    if (duplicate >= 0) {
      if (WiFi.RSSI(i) > WiFi.RSSI(entries[duplicate])) entries[duplicate]=i;
    } else if (count < LW_WIFI_SCAN_MAX_NETWORKS) entries[count++]=i;
    else {
      int weakest=0;
      for (int j=1;j<count;j++) if (WiFi.RSSI(entries[j]) < WiFi.RSSI(entries[weakest])) weakest=j;
      if (WiFi.RSSI(i) > WiFi.RSSI(entries[weakest])) entries[weakest]=i;
    }
  }
  for (int i=0;i<count;i++) for (int j=i+1;j<count;j++) {
    if (WiFi.RSSI(entries[j]) > WiFi.RSSI(entries[i])) { int t=entries[i]; entries[i]=entries[j]; entries[j]=t; }
  }
  for (int i=0;i<count;i++) {
    auto network=networks.add<JsonObject>();
    network["ssid"]=WiFi.SSID(entries[i]); network["rssi"]=WiFi.RSSI(entries[i]);
    network["secure"]=WiFi.encryptionType(entries[i]) != WIFI_AUTH_OPEN;
  }
}

// A copy of `value` no longer than maxBytes, cut on a character boundary so the
// reply never carries half of a multi-byte character.
String usbBoundedText(const String& value, size_t maxBytes) {
  size_t keep = lightweaver::utf8BoundedLength(value.c_str(), value.length(), maxBytes);
  String out;
  for (size_t i = 0; i < keep; i++) out += value.c_str()[i];
  return out;
}

// Who the card is and what it plays, on every USB reply. Additive: Studio that
// predates these fields ignores them. Bounded (about 300 bytes at most) so the
// reply stays far inside the 32 KiB line the Studio readers accept, even next to
// a 20-network scan.
void writeUsbCardSummary(JsonDocument& response) {
  const auto& cfg = *runtimeConfigPtr;
  response["projectId"] = usbBoundedText(cfg.pieceId, 64);
  response["projectName"] = usbBoundedText(cfg.pieceName, 48);
  response["projectRevision"] = cfg.projectRevision;
  response["projectFingerprint"] = usbBoundedText(cfg.projectFingerprint, 96);
  response["hasProject"] = runtimeKnownGoodProject();
  response["cardName"] = usbBoundedText(runtimeCardName(), lightweaver::kCardNameMaxBytes);
}

bool usbWifiIdentityMatches(JsonDocument& request) {
  return request["expectedCardId"].is<const char*>() &&
      request["expectedCardId"].as<String>() == runtimeCardId() &&
      request["expectedBootId"].is<const char*>() &&
      request["expectedBootId"].as<String>() == runtimeBootId() &&
      request["expectedFirmwareVersion"].is<const char*>() &&
      request["expectedFirmwareVersion"].as<String>() == LW_FIRMWARE_VERSION &&
      request["expectedBuildId"].is<const char*>() &&
      request["expectedBuildId"].as<String>() == LW_BUILD_ID &&
      request["expectedBuildNumber"].is<uint32_t>() &&
      request["expectedBuildNumber"].as<uint32_t>() == LW_BUILD_NUMBER;
}

void handleUsbWifiRequest() {
  JsonDocument request;
  // Mutable input uses ArduinoJson's zero-copy parsing. The receive buffer is
  // scrubbed unconditionally immediately after handling this frame.
  if (deserializeJson(request, const_cast<char*>(usbWifiLine.data()), usbWifiLine.size()) ||
      !request.is<JsonObject>() || request["protocol"].as<String>() != "lightweaver-usb-wifi" ||
      !request["version"].is<unsigned>() || request["version"].as<unsigned>() != 1 ||
      !request["id"].is<const char*>() || !lightweaver::usbWifiRequestIdValid(request["id"]) ||
      !request["command"].is<const char*>()) return;
  String command = request["command"].as<String>();
  if (command != "hello" && command != "scan" && command != "status" && command != "provision") return;
  JsonDocument response;
  response["protocol"] = "lightweaver-usb-wifi";
  response["version"] = 1;
  response["id"] = request["id"].as<const char*>();
  response["command"] = command;
  response["cardId"] = runtimeCardId();
  response["bootId"] = runtimeBootId();
  response["firmwareVersion"] = LW_FIRMWARE_VERSION;
  response["buildId"] = LW_BUILD_ID;
  response["buildNumber"] = LW_BUILD_NUMBER;
  response["usbWifiProvisioning"] = true;
  // Scan and provision work on a card that already holds a project: a cable is
  // physical possession, and the change touches only the Wi-Fi keys. Studio
  // offers it only when this is true, so older cards keep fresh-install-only.
  response["usbWifiChange"] = true;
  writeUsbCardSummary(response);
  bool eligible = !runtimeKnownGoodProject() && !runtimeSafeModeActive() &&
      !runtimeConfigPtr->pieceId.length() && !runtimeConfigPtr->wifi.proven;
  response["freshInstallEligible"] = eligible;
  const char* error = nullptr;
  if (command != "hello" && !usbWifiIdentityMatches(request)) error = "identity_mismatch";
  else if (command == "scan") {
    if (usbWifiJoinStartAt || runtimeConfigPtr->wifiRuntime.connectivity.phase == lightweaver::ConnectivityPhase::Joining)
      error = "busy";
    else writeUsbWifiScan(response, request["refresh"] | false);
  } else if (command == "provision") {
    const auto ssid = request["ssid"].as<JsonString>();
    const auto password = request["password"].as<JsonString>();
    if (!request["ssid"].is<const char*>() || !request["password"].is<const char*>() ||
        !request["clearPassword"].is<bool>() || ssid.size() < 1 || ssid.size() > 32 ||
        password.size() > 63 || strlen(ssid.c_str()) != ssid.size() || strlen(password.c_str()) != password.size() ||
        (password.size() > 0 && password.size() < 8) ||
        (password.size() == 0 && !request["clearPassword"].as<bool>()) ||
        (password.size() > 0 && request["clearPassword"].as<bool>())) error = "invalid_credentials";
    else if (usbWifiAttemptId == request["id"].as<String>()) {
      // Duplicate delivery reconciles the existing attempt instead of writing
      // credentials or advancing the handoff generation a second time.
      response["accepted"] = true;
    } else if (usbWifiJoinStartAt || wifiJoinFencePending ||
               runtimeConfigPtr->wifiRuntime.connectivity.phase == lightweaver::ConnectivityPhase::Joining) {
      error = "busy";
    } else {
      // A card that already has a proven network keeps it until the new one is
      // proven. If the previous network cannot be kept, nothing is changed.
      const bool worthKeeping = lightweaver::wifiFallbackWorthKeeping(
          runtimeConfigPtr->wifi.ssid.length() > 0, runtimeConfigPtr->wifi.proven);
      bool kept = false;
      if (worthKeeping) {
        String keepMessage;
        kept = stashPreviousWifiCredentials(*runtimeConfigPtr, keepMessage);
      } else {
        discardPreviousWifiCredentials();
      }
      JsonDocument credentials;
      credentials["ssid"] = ssid;
      credentials["password"] = password;
      credentials["clearPassword"] = request["clearPassword"].as<bool>();
      // The hostname belongs to the card, not to the network: a Wi-Fi change
      // must not reset an owner's name for it back to the default.
      if (runtimeConfigPtr->wifi.hostname.length()) credentials["hostname"] = runtimeConfigPtr->wifi.hostname;
      String serialized, message;
      serializeJson(credentials, serialized);
      bool saved = (!worthKeeping || kept) &&
          saveWifiConfigJson(serialized, *runtimeConfigPtr, message);
      for (size_t i=0;i<serialized.length();i++) serialized[i] = 0;
      if (!saved) {
        if (kept) discardPreviousWifiCredentials();
        error = "persistence_failed";
      } else {
        usbWifiFallbackKept = kept;
        usbWifiRollbackPending = false;
        usbWifiPreviousRestored = false;
        usbWifiObserveDisconnects = false;
        usbWifiDisconnectReason = 0;
        usbWifiJoinFailed = false;
        usbWifiAttemptId = request["id"].as<String>();
        usbWifiAttemptGeneration = max(usbWifiAttemptGeneration, runtimeConfigPtr->wifiRuntime.connectivity.generation) + 1U;
        if (!usbWifiAttemptGeneration) usbWifiAttemptGeneration = 1;
        wifiJoinObserveEvents = false;
        wifiJoinDisconnectReason = 0;
        wifiJoinSawAssociation = false;
        runtimeConfigPtr->wifiRuntime.joinDiagnostics.begin(usbWifiAttemptGeneration);
        // Stop only the station interface, retaining the setup AP. STA_STOP
        // is an event-queue fence after the prior disconnect events; do not
        // arm reason capture or start new credentials until it was observed.
        WiFi.scanDelete();
        usbWifiStationStopped = (WiFi.getMode() & WIFI_STA) == 0;
        WiFi.enableSTA(false);
        runtimeConfigPtr->wifiRuntime.connectivity = lightweaver::ConnectivityState();
        runtimeConfigPtr->wifiRuntime.stationIp = "";
        runtimeConfigPtr->wifiRuntime.lastError = "";
        runtimeSetWifiTransitionPending(true);
        usbWifiJoinStartAt = millis() + 300;
        if (!usbWifiJoinStartAt) usbWifiJoinStartAt = 1;
        response["accepted"] = true;
      }
    }
  }
  response["ok"] = error == nullptr;
  if (error) response["error"] = error;
  writeUsbWifiStatus(response);
  response["handoffGeneration"] = usbWifiAttemptGeneration;
  // No generic response serialization of the request, credentials, or NVS.
  Serial.println();
  serializeJson(response, Serial);
  Serial.println();
}

void handleUsbWifi() {
  if (!runtimeConfigPtr) return;
  if (usbWifiJoinStartAt && int32_t(millis()-usbWifiJoinStartAt) >= 0) {
    if (usbWifiStationStopped) {
      usbWifiJoinStartAt = 0;
      usbWifiDisconnectReason = 0;
      usbWifiObserveDisconnects = true;
      beginStationJoin(*runtimeConfigPtr, usbWifiAttemptGeneration);
    } else if (uint32_t(millis()-usbWifiJoinStartAt) > 2000) {
      usbWifiJoinStartAt = 0;
      usbWifiJoinFailed = true;
      runtimeConfigPtr->wifiRuntime.joinDiagnostics.stationStartFailed(usbWifiAttemptGeneration);
      runtimeConfigPtr->wifiRuntime.lastError = "station restart could not be confirmed";
      runtimeSetWifiTransitionPending(false);
      // The new network was never even tried; the kept one is still the only
      // network this card is known to work on.
      if (lightweaver::wifiFallbackStep(usbWifiFallbackKept, false, true) ==
          lightweaver::WifiFallbackStep::Restore) {
        usbWifiRollbackPending = true;
      }
    }
  }
  if (usbWifiRollbackPending && !usbWifiJoinStartAt && !wifiJoinFencePending) {
    usbWifiRollbackPending = false;
    usbWifiFallbackKept = false;
    String restoreMessage;
    // On failure the kept slot stays in NVS and the next boot restores it.
    if (restorePreviousWifiCredentials(runtimeConfigPtr, restoreMessage)) {
      usbWifiPreviousRestored = true;
      usbWifiObserveDisconnects = false;
      // Same fenced rejoin a web submission uses, on credentials that are proven,
      // so association alone finishes it (generation 0) and retires the AP.
      webJoinWaitsForPriorStop = false;
      webJoinRequiresFence = true;
      beginStationJoin(*runtimeConfigPtr, 0);
    }
  }
  if (usbWifiLine.size() && uint32_t(millis()-usbWifiLastByteMs) > 2000) usbWifiLine.clear();
  // A hostile or damaged USB sender cannot starve network/LED work.
  for (size_t budget=0; budget<256 && Serial.available(); budget++) {
    usbWifiLastByteMs = millis();
    if (usbWifiLine.push(static_cast<char>(Serial.read()))) {
      handleUsbWifiRequest();
      usbWifiLine.clear();
    }
  }
}

}

// The control endpoints are unauthenticated, so never echo "*": with the old
// wildcard (plus Allow-Private-Network) any public website the homeowner
// visited could pass Chrome's private-network preflight and command the card,
// including credential wipe. Mirrors the postMessage bridge allowlist
// (LW_STUDIO_ORIGINS + localhost). Native
// apps and curl send no Origin header and are unaffected; the card's own
// pages are same-origin and need no CORS at all.
// Global (declared in LightweaverWeb.h): the WLED-compat JSON API shares it.
String runtimeRecipeCapabilities() {
  JsonDocument doc;
  lightweaver::writeNativeRecipeCapabilities(
      doc.to<JsonObject>(), LW_FIRMWARE_VERSION, LW_BUILD_ID);
  String serialized;
  serializeJson(doc, serialized);
  return serialized;
}

bool corsOriginAllowed(const String& origin) {
  if (!origin.length()) return false;
  // EXACT origins only. Suffix matching (".mandalacodes.com",
  // ".lightweaver-edw.pages.dev") previously trusted any subdomain — including
  // attacker-controlled Pages preview deployments — to drive the
  // unauthenticated control endpoints. The card legitimately needs only the
  // production Studio and local dev origins.
  if (origin == "https://led.mandalacodes.com") return true;
  if (origin == "https://lightweaver-edw.pages.dev") return true;
  if (origin == "http://localhost" || origin.startsWith("http://localhost:")) return true;
  if (origin == "https://localhost" || origin.startsWith("https://localhost:")) return true;
  if (origin == "http://127.0.0.1" || origin.startsWith("http://127.0.0.1:")) return true;
  return false;
}

// Called by the pinned Arduino WebServer parser before raw or regular
// handlers run. Returning false means the response was sent here.
bool admitLightweaverExactHttpRequest(WebServer& web, bool routeRegistered) {
  using lightweaver::ExactWriteResult;
  const bool preflight = web.method() == HTTP_OPTIONS;
  ExactWriteResult result = ExactWriteResult::identityRequired;
  if (routeRegistered && !preflight) {
    const String expectedCardId = web.header("X-Lightweaver-Card-Id");
    const String expectedBootId = web.header("X-Lightweaver-Boot-Id");
    const String cardId = runtimeCardId();
    const String bootId = runtimeBootId();
    result = lightweaver::exactWriteIdentity(
        expectedCardId.c_str(), expectedBootId.c_str(), cardId.c_str(), bootId.c_str());
    if (result == ExactWriteResult::accepted) return true;
  }

  const String origin = web.header("Origin");
  if (corsOriginAllowed(origin)) {
    web.sendHeader("Access-Control-Allow-Origin", origin);
    web.sendHeader("Vary", "Origin");
    web.sendHeader("Access-Control-Allow-Headers",
        "Content-Type,X-Lightweaver-Card-Id,X-Lightweaver-Boot-Id,"
        "X-Lightweaver-Owner-Session,X-Lightweaver-Operation-Generation,"
        "X-Lightweaver-Expected-Head,X-Lightweaver-Capability,"
        "X-Lightweaver-Release-Build,X-Lightweaver-Ticket-Sha256");
    web.sendHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    web.sendHeader("Access-Control-Allow-Private-Network", "true");
  }
  // This is still the parser, before WebServer resets its response length.
  web.setContentLength(CONTENT_LENGTH_NOT_SET);
  web.sendHeader("Cache-Control", "no-store");
  if (!routeRegistered) {
    web.send(404, "application/json", "{\"ok\":false,\"reason\":\"exact-write-unsupported\"}");
  } else if (preflight) {
    web.send(204, "text/plain", "");
  } else if (result == ExactWriteResult::wrongCard) {
    web.send(409, "application/json", "{\"ok\":false,\"reason\":\"wrong-card\"}");
  } else if (result == ExactWriteResult::wrongBoot) {
    web.send(409, "application/json", "{\"ok\":false,\"reason\":\"card-restarted\"}");
  } else {
    web.send(400, "application/json", "{\"ok\":false,\"reason\":\"identity-required\"}");
  }
  return false;
}

void setupLightweaverWeb(RuntimeConfig& config, ErrorCode& errorCode, uint16_t& totalPixels, uint8_t& currentLookIndex) {
  runtimeConfigPtr = &config;
  errorCodePtr = &errorCode;
  totalPixelsPtr = &totalPixels;
  currentLookIndexPtr = &currentLookIndex;

  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t info) {
    if (event == ARDUINO_EVENT_WIFI_STA_STOP) usbWifiStationStopped = true;
    if (event == ARDUINO_EVENT_WIFI_STA_CONNECTED && wifiJoinObserveEvents)
      wifiJoinSawAssociation = true;
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED && usbWifiObserveDisconnects) {
      const uint16_t reason = info.wifi_sta_disconnected.reason;
      // ASSOC_LEAVE is the driver's own deliberate disconnect, not evidence
      // about a router or a password. Never let it replace a useful reason.
      if (reason != 8) usbWifiDisconnectReason = reason;
    }
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED && wifiJoinObserveEvents) {
      const uint16_t reason = info.wifi_sta_disconnected.reason;
      if (reason != 8) wifiJoinDisconnectReason = reason;
    }
  });
  startApMode(config);
  // A proven network resumes with generation 0 (no handoff). Only a card whose
  // credentials have never reached Station re-opens the first-join handoff on
  // boot, and that one is genuinely still being commissioned.
  if (config.wifi.ssid.length()) {
    beginStationJoin(config, config.wifi.proven ? 0 : 1);
  }

  server.on("/", HTTP_GET, handleRoot);
  server.on("/api/status", HTTP_OPTIONS, handleOptions);
  server.on("/api/status", HTTP_GET, handleStatus);
  server.on("/api/config", HTTP_OPTIONS, handleOptions);
  server.on("/api/wiring/status", HTTP_OPTIONS, handleOptions);
  server.on("/api/wiring/status", HTTP_GET, handleWiringStatus);
  server.on("/api/wiring/candidate", HTTP_OPTIONS, handleOptions);
  server.addHandler(new BoundedRuntimeRequestHandler());
  server.on("/api/wiring/activate", HTTP_OPTIONS, handleOptions);
  server.on("/api/wiring/activate", HTTP_POST, handleWiringActivate);
  server.on("/api/wiring/confirm", HTTP_OPTIONS, handleOptions);
  server.on("/api/wiring/confirm", HTTP_POST, handleWiringConfirm);
  server.on("/api/wiring/rollback", HTTP_OPTIONS, handleOptions);
  server.on("/api/wiring/rollback", HTTP_POST, handleWiringRollback);
  server.on("/api/wiring/discover", HTTP_OPTIONS, handleOptions);
  server.on("/api/wiring/discover", HTTP_POST, handleWiringDiscover);
  server.on("/api/wifi", HTTP_OPTIONS, handleOptions);
  server.on("/api/wifi/handoff-ack", HTTP_OPTIONS, handleOptions);
  server.addHandler(new BoundedWifiRequestHandler());
  server.on("/api/wifi/scan", HTTP_GET, handleWifiScan);
  server.on("/api/reboot", HTTP_OPTIONS, handleOptions);
  server.on("/api/reboot", HTTP_POST, handleReboot);
  server.on("/api/control", HTTP_OPTIONS, handleOptions);
  server.addHandler(new BoundedControlRequestHandler());
  server.on("/api/sound/levels", HTTP_OPTIONS, handleOptions);
  server.addHandler(new BoundedSoundLevelsRequestHandler());
  server.on("/api/recover-lights", HTTP_OPTIONS, handleOptions);
  server.on("/api/recover-lights", HTTP_POST, handleRecoverLights);
  server.on("/api/identify", HTTP_OPTIONS, handleOptions);
  server.on("/api/identify", HTTP_POST, handleIdentify);
  server.on("/api/factory-reset", HTTP_OPTIONS, handleOptions);
  server.on("/api/factory-reset", HTTP_POST, handleFactoryReset);
  server.on("/api/reset-wifi", HTTP_OPTIONS, handleOptions);
  server.on("/api/reset-wifi", HTTP_POST, handleResetWifi);
  server.on("/api/card-name", HTTP_OPTIONS, handleOptions);
  server.on("/api/card-name", HTTP_POST, handleCardNamePost);
  server.on("/api/clear-project", HTTP_OPTIONS, handleOptions);
  server.on("/api/clear-project", HTTP_POST, handleClearProject);
  server.on("/api/rename", HTTP_OPTIONS, handleOptions);
  server.on("/api/rename", HTTP_POST, handleRenamePost);
  server.on("/api/firmware-info", HTTP_OPTIONS, handleOptions);
  server.on("/api/firmware-info", HTTP_GET, handleFirmwareInfo);
  server.on("/api/client-pattern", HTTP_OPTIONS, handleOptions);
  server.on("/api/client-pattern", HTTP_GET, handleClientPatternGet);
  server.on("/api/client-playlist", HTTP_OPTIONS, handleOptions);
  server.on("/api/client-playlist", HTTP_GET, handleClientPlaylistGet);
  server.on("/api/patterns", HTTP_OPTIONS, handleOptions);
  server.on("/api/patterns", HTTP_GET, handlePatterns);
  server.on("/api/zones", HTTP_OPTIONS, handleOptions);
  server.on("/api/zones", HTTP_GET, handleZones);
  server.on("/api/frame", HTTP_OPTIONS, handleOptions);
  server.on("/api/frame", HTTP_GET, handleFrameReadback);
  server.on("/api/beacon/port", HTTP_OPTIONS, handleOptions);
  server.on("/api/beacon/port", HTTP_GET, handleBeaconPort);
  server.on("/api/beacon/port", HTTP_POST, handleBeaconPort);

  registerLightweaverOwnerCapability(server);
  registerLightweaverCrashRecorder(server);
  registerLightweaverHttpFrameStream(server);
  registerLightweaverFirmwareUpdate(server);
  registerLightweaverProjectRepository(server);
  registerLightweaverMedia(server);
  registerLightweaverCardStudio(server);

  // Pretend-WLED JSON API — lets the existing designer's WLED bar +
  // DevicesPanel + live-frame push path talk to the card without changes.
  lw_wled::registerEndpoints(server);

  // Captive-portal probes from iOS / Android / Windows — redirect to root
  server.on("/generate_204", HTTP_GET, handleCaptiveProbe);
  server.on("/gen_204", HTTP_GET, handleCaptiveProbe);
  server.on("/hotspot-detect.html", HTTP_GET, handleCaptiveProbeApple);
  server.on("/library/test/success.html", HTTP_GET, handleCaptiveProbeApple);
  server.on("/ncsi.txt", HTTP_GET, handleCaptiveProbe);
  server.on("/connecttest.txt", HTTP_GET, handleCaptiveProbe);
  server.on("/redirect", HTTP_GET, handleCaptiveProbe);
  server.onNotFound(handleNotFound);

  // WebServer only exposes request headers registered here; sendCors() needs
  // Origin to echo the allowlisted caller instead of a wildcard.
  static const char* kCollectedHeaders[] = {
    "Origin", "X-Lightweaver-Card-Id", "X-Lightweaver-Boot-Id",
    "X-Lightweaver-Owner-Session", "X-Lightweaver-Operation-Generation",
    "X-Lightweaver-Expected-Head", "X-Lightweaver-Capability"
  };
  server.collectHeaders(kCollectedHeaders,
      sizeof(kCollectedHeaders) / sizeof(kCollectedHeaders[0]));

  server.protectRegisteredHandlers();
  server.begin();
  // No speculative boot scan: it parked the radio off-channel during the exact
  // seconds a phone is joining the hotspot. The setup page asks for a scan when
  // it loads, which is the only moment the list is actually needed.
}

// Home routers move a card's address on a lease, so the owner's only stable
// handle on it is its name. The mDNS responder is bound to a particular WiFi
// association and goes quiet after a reconnect — or simply ages out — leaving
// <hostname>.local unresolvable while the card sits there working. Studio then
// reads "cannot find it" as "this card is new" and sends the owner to a setup
// hotspot that does not exist. Re-announcing on a slow timer keeps the name
// answering for the life of the piece, which is what makes the address stop
// mattering at all.
static uint32_t lastMdnsAnnounceMs = 0;

void handleLightweaverWeb() {
  if (dnsServerActive) dnsServer.processNextRequest();
  handleUsbWifi();
  if (!usbWifiJoinStartAt) maintainConnectivity();
  handleLightweaverHttpFrameStream();
  handleLightweaverFirmwareUpdate();
  const uint32_t nowMs = millis();
  if (WiFi.status() == WL_CONNECTED
      && (lastMdnsAnnounceMs == 0 || nowMs - lastMdnsAnnounceMs >= lightweaver::LW_MDNS_REANNOUNCE_MS)) {
    lastMdnsAnnounceMs = nowMs;
    if (lastAnnouncedHostname.length()) announceMdns(lastAnnouncedHostname);
  }
  server.releaseSilentClient(LW_HTTP_SILENT_CLIENT_MS);
  server.handleClient();
}
