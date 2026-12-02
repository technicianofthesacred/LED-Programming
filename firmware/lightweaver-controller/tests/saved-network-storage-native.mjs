// Run after `pio run`: use the exact pinned ArduinoJson parser with an NVS adapter.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const root = resolve(import.meta.dirname, '..');
const json = resolve(root, '.pio/libdeps/esp32-s3-n16r8/ArduinoJson/src');
assert.ok(existsSync(join(json, 'ArduinoJson.h')), 'run pio build first to install the pinned ArduinoJson dependency');
const source = readFileSync(join(root, 'src/LightweaverStorage.cpp'), 'utf8');
const body = source.slice(source.indexOf('bool saveWifiConfigJson('), source.indexOf('// ---- USB Wi-Fi change: previous credentials fallback'));
const runtime = readFileSync(join(root, 'src/main.cpp'), 'utf8');
const rename = runtime.slice(runtime.indexOf('bool runtimeRename('), runtime.indexOf('void runtimeSetCustomHue('));
const dir = mkdtempSync(join(tmpdir(), 'lw-wifi-storage-'));
try {
 writeFileSync(join(dir, 'test.cpp'), `
#include <string>
#include <cassert>
#include <ArduinoJson.h>
#include "${join(root, 'src/LightweaverWifiCredentialPolicy.h')}"
using String = std::string;
struct WifiConfig {String ssid,password,hostname;};
struct RuntimeConfig {WifiConfig wifi; String pieceName;};
static int writes=0;
static bool writeOk=true;
static String stored;
static String savedPieceName;
static String pieceName;
static RuntimeConfig runtimeConfig;
static bool wifiKeyExists = false;
static bool openOk = true;
static bool pieceWriteOk = true;
constexpr const char* NVS_NAMESPACE="lightweaver";
constexpr const char* NVS_WIFI_KEY="wifi";
constexpr const char* NVS_PIECE_NAME_KEY="pieceName";
struct Preferences {
 bool begin(const char*, bool) { return openOk; }
 bool isKey(const char* key) { return String(key) == NVS_WIFI_KEY && wifiKeyExists; }
 String getString(const char*, const String& fallback) { return wifiKeyExists ? stored : fallback; }
 size_t putString(const char* key, const String& value) {
   writes++;
   if (String(key) == NVS_PIECE_NAME_KEY) {
     if (!pieceWriteOk) return 0;
     savedPieceName = value;
   } else {
     if (!writeOk) return 0;
     stored = value;
     wifiKeyExists = true;
   }
   return value.length();
 }
 void end(){}
};
${body}
${rename}
int main(){
 RuntimeConfig cfg;cfg.wifi={"Gallery","secret-for-test","my-card"};String message;
 assert(saveWifiConfigJson(R"({"reuseSaved":true})",cfg,message));
 assert(writes==0 && cfg.wifi.password=="secret-for-test");
 assert(saveWifiConfigJson(R"({"ssid":"Gallery","password":""})",cfg,message));
 assert(writes==1 && cfg.wifi.password=="secret-for-test" && cfg.wifi.hostname=="my-card");
 JsonDocument saved;deserializeJson(saved,stored);assert(saved["password"]=="secret-for-test");
 writeOk=false;
 assert(!saveWifiConfigJson(R"({"ssid":"Other","password":"replacement"})",cfg,message));
 assert(cfg.wifi.ssid=="Gallery" && cfg.wifi.password=="secret-for-test");
 writeOk=true;
 assert(saveWifiConfigJson(R"({"ssid":"Other","password":""})",cfg,message));
 assert(cfg.wifi.password.empty());
 cfg.wifi={"Gallery","old-secret","my-card"};
 assert(saveWifiConfigJson(R"({"ssid":"Gallery","password":"typed-but-open","clearPassword":true})",cfg,message));
 assert(cfg.wifi.password.empty());
 assert(!saveWifiConfigJson(R"({"reuseSaved":true,"ssid":"Other"})",cfg,message));
 assert(!saveWifiConfigJson(R"({"ssid":"Gallery","password":null})",cfg,message));

 runtimeConfig.wifi = {"Gallery", "secret-for-test", "my-card"};
 pieceName = runtimeConfig.pieceName = "Original piece";
 stored = R"({"ssid":"Gallery","password":"secret-for-test","hostname":"my-card","proven":true,"channel":6,"future":{"version":2}})";
 assert(runtimeRename("", "renamed-card", message));
 assert(runtimeConfig.wifi.hostname == "renamed-card");
 assert(!deserializeJson(saved, stored));
 assert(saved["ssid"] == "Gallery" && saved["password"] == "secret-for-test");
 assert(saved["hostname"] == "renamed-card");
 assert(saved["proven"] == true && saved["channel"] == 6 && saved["future"]["version"] == 2);

 const String renamedRecord = stored;
 writeOk = false;
 assert(!runtimeRename("New piece", "other-card", message));
 assert(runtimeConfig.wifi.hostname == "renamed-card" && stored == renamedRecord);
 assert(pieceName == "Original piece" && runtimeConfig.pieceName == "Original piece");
 writeOk = true;

 pieceWriteOk = false;
 assert(!runtimeRename("New piece", "", message));
 assert(pieceName == "Original piece" && runtimeConfig.pieceName == "Original piece");
 pieceWriteOk = true;

 openOk = false;
 assert(!runtimeRename("", "other-card", message));
 assert(runtimeConfig.wifi.hostname == "renamed-card" && stored == renamedRecord);
 openOk = true;

 for (const String& invalidRecord : {String(""), String("[]"), String("{malformed}")}) {
   stored = invalidRecord;
   assert(!runtimeRename("", "other-card", message));
   assert(runtimeConfig.wifi.hostname == "renamed-card" && stored == invalidRecord);
 }

 wifiKeyExists = false;
 assert(runtimeRename("New piece", "first-name", message));
 assert(pieceName == "New piece" && savedPieceName == "New piece");
 assert(!deserializeJson(saved, stored));
 assert(saved["hostname"] == "first-name" && saved["ssid"] == "Gallery");
 assert(saved["password"] == "secret-for-test");
}
`);
 execFileSync('c++', ['-std=c++17','-Wall','-Wextra','-Werror','-I'+json,join(dir,'test.cpp'),'-o',join(dir,'test')]);
 execFileSync(join(dir,'test'));
} finally {rmSync(dir,{recursive:true,force:true});}
console.log('actual saved-network parser/persistence tests passed');
