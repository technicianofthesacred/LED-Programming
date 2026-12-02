// Runs the production storage code for a USB Wi-Fi change and for the card name
// against a keyed NVS adapter. Proves: a Wi-Fi change writes only the two Wi-Fi
// keys (every project, look, playlist, output and wiring key is left byte for
// byte), the previous proven network is kept and restored exactly, a power cut
// between steps leaves a state the boot path finishes, and the card name has its
// own key that a project clear never names.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const root = resolve(import.meta.dirname, '..');
const json = resolve(root, '.pio/libdeps/esp32-s3-n16r8/ArduinoJson/src');
assert.ok(existsSync(join(json, 'ArduinoJson.h')), 'run pio build first to install the pinned ArduinoJson dependency');
const source = readFileSync(join(root, 'src/LightweaverStorage.cpp'), 'utf8');
const wifiFunctions = source.slice(source.indexOf('bool saveWifiConfigJson('), source.indexOf('String runtimeStatusJson('));
const proven = source.slice(source.indexOf('bool markWifiCredentialsProven('), source.indexOf('void applyDefaultRuntimeConfig('));
const overlay = source.slice(source.indexOf('void overlayNvsWifi('), source.indexOf('// An owner\'s explicit rename'));
const clearProject = source.slice(source.indexOf('bool clearRuntimeProjectStorage('), source.indexOf('// ---- Live-look resume record NVS persistence'));
// The two Wi-Fi keys and the card name are the only keys these paths may name.
for (const [name, text] of [['saveWifiConfigJson..runtimeStatusJson', wifiFunctions], ['markWifiCredentialsProven', proven], ['overlayNvsWifi', overlay]]) {
  const keys = [...text.matchAll(/NVS_[A-Z_]+_KEY/g)].map(match => match[0]);
  for (const key of keys) {
    assert.ok(['NVS_WIFI_KEY', 'NVS_WIFI_PREVIOUS_KEY', 'NVS_CARD_NAME_KEY'].includes(key), `${name} names ${key}`);
  }
}
assert.doesNotMatch(clearProject, /NVS_CARD_NAME_KEY|NVS_WIFI_PREVIOUS_KEY|NVS_WIFI_KEY/, 'a project clear must not name the card name or either Wi-Fi key');
const dir = mkdtempSync(join(tmpdir(), 'lw-usb-wifi-storage-'));
try {
  writeFileSync(join(dir, 'test.cpp'), `
#include <string>
#include <map>
#include <vector>
#include <cassert>
#include <ArduinoJson.h>
#include "${join(root, 'src/LightweaverWifiCredentialPolicy.h')}"
#include "${join(root, 'src/LightweaverWifiChannelPolicy.h')}"
#include "${join(root, 'src/LightweaverCardNamePolicy.h')}"
using String = std::string;
struct WifiConfig {String ssid,password,hostname="lightweaver";bool proven=false;uint8_t channel=0;};
struct RuntimeConfig {WifiConfig wifi;};
constexpr const char* NVS_NAMESPACE="lightweaver";
constexpr const char* NVS_WIFI_KEY="wifi";
constexpr const char* NVS_WIFI_PREVIOUS_KEY="wifiPrev";
constexpr const char* NVS_CARD_NAME_KEY="cardName";
static std::map<String,String> nvs;
static std::vector<String> written;      // every key written or removed, in order
static int failWriteAfter=-1;            // power cut: Nth write from now fails
static bool openOk=true;
struct Preferences {
 bool begin(const char*, bool) { return openOk; }
 bool isKey(const char* key) { return nvs.count(key)>0; }
 String getString(const char* key, const String& fallback) { return nvs.count(key)?nvs[key]:fallback; }
 size_t putString(const char* key, const String& value) {
   if (failWriteAfter==0) return 0;
   if (failWriteAfter>0) failWriteAfter--;
   written.push_back(key); nvs[key]=value; return value.length();
 }
 bool remove(const char* key) { if (failWriteAfter==0) return false; if (failWriteAfter>0) failWriteAfter--; written.push_back(String("-")+key); return nvs.erase(key)>0; }
 void end(){}
};
${wifiFunctions}
bool discardPreviousWifiCredentials();
${proven.replace('bool markWifiCredentialsProven(', 'bool markWifiCredentialsProvenForTest(')}
${overlay.replace('void overlayNvsWifi(', 'void overlayNvsWifiForTest(')}
static const String kProject = "{\\"piece\\":{\\"id\\":\\"owner-project\\"},\\"looks\\":[1,2,3]}";
static void seedProject(){
 nvs["kgConfigBlob"]=kProject; nvs["kgSlot"]="1"; nvs["liveLook"]="{live}"; nvs["pieceName"]="Gallery wall";
 nvs["clientPlaylist"]="[a,b]"; nvs["candidateState"]="none";
}
static void assertProjectUntouched(){
 assert(nvs["kgConfigBlob"]==kProject && nvs["kgSlot"]=="1" && nvs["liveLook"]=="{live}");
 assert(nvs["pieceName"]=="Gallery wall" && nvs["clientPlaylist"]=="[a,b]" && nvs["candidateState"]=="none");
}
static void assertOnlyWifiKeysWritten(){
 for (const String& key : written) assert(key=="wifi"||key=="wifiPrev"||key=="-wifiPrev");
}
static RuntimeConfig onHome(){
 RuntimeConfig c; c.wifi.ssid="Home"; c.wifi.password="home-secret"; c.wifi.hostname="my-card"; c.wifi.proven=true; c.wifi.channel=6;
 nvs[NVS_WIFI_KEY]="{\\"ssid\\":\\"Home\\",\\"password\\":\\"home-secret\\",\\"hostname\\":\\"my-card\\",\\"proven\\":true,\\"channel\\":6}";
 return c;
}
static JsonDocument parse(const String& value){JsonDocument d; assert(!deserializeJson(d,value)); return d;}
int main(){
 String message;
 // ---- A USB change on a proven card: keep, write, fail to join, restore ----
 seedProject();
 RuntimeConfig cfg=onHome();
 assert(lightweaver::wifiFallbackWorthKeeping(cfg.wifi.ssid.length()>0,cfg.wifi.proven));
 assert(stashPreviousWifiCredentials(cfg,message) && previousWifiCredentialsStashed());
 assert(saveWifiConfigJson(R"({"ssid":"Office","password":"office-secret","clearPassword":false,"hostname":"my-card"})",cfg,message));
 assert(cfg.wifi.ssid=="Office" && !cfg.wifi.proven && cfg.wifi.channel==0 && cfg.wifi.hostname=="my-card");
 assert(parse(nvs[NVS_WIFI_KEY])["ssid"]=="Office" && parse(nvs[NVS_WIFI_KEY])["proven"]==false);
 auto kept=parse(nvs[NVS_WIFI_PREVIOUS_KEY]);
 assert(kept["ssid"]=="Home" && kept["password"]=="home-secret" && kept["hostname"]=="my-card" && kept["channel"]==6);
 assertProjectUntouched(); assertOnlyWifiKeysWritten();
 // The new network never joins: the kept one comes back, proven, with its channel.
 assert(restorePreviousWifiCredentials(&cfg,message));
 assert(cfg.wifi.ssid=="Home" && cfg.wifi.password=="home-secret" && cfg.wifi.proven && cfg.wifi.channel==6 && cfg.wifi.hostname=="my-card");
 auto back=parse(nvs[NVS_WIFI_KEY]);
 assert(back["ssid"]=="Home" && back["proven"]==true && back["channel"]==6 && back["hostname"]=="my-card");
 assert(!previousWifiCredentialsStashed());
 assertProjectUntouched(); assertOnlyWifiKeysWritten();
 assert(!restorePreviousWifiCredentials(&cfg,message)); // nothing left to restore

 // ---- The new network joins: the kept one is dropped when it is proven ----
 written.clear(); cfg=onHome();
 assert(stashPreviousWifiCredentials(cfg,message));
 assert(saveWifiConfigJson(R"({"ssid":"Office","password":"office-secret","clearPassword":false,"hostname":"my-card"})",cfg,message));
 assert(markWifiCredentialsProvenForTest(cfg,11));
 assert(!previousWifiCredentialsStashed() && cfg.wifi.proven && parse(nvs[NVS_WIFI_KEY])["channel"]==11);
 assertProjectUntouched(); assertOnlyWifiKeysWritten();

 // ---- Power is cut before the new network is proven: boot restores the old one ----
 written.clear(); cfg=onHome();
 assert(stashPreviousWifiCredentials(cfg,message));
 assert(saveWifiConfigJson(R"({"ssid":"Office","password":"office-secret","clearPassword":false,"hostname":"my-card"})",cfg,message));
 RuntimeConfig rebooted; // a fresh boot reads NVS only
 overlayNvsWifiForTest(rebooted);
 assert(rebooted.wifi.ssid=="Home" && rebooted.wifi.proven && rebooted.wifi.channel==6 && !previousWifiCredentialsStashed());
 assertProjectUntouched(); assertOnlyWifiKeysWritten();

 // ---- Power cut between rewriting the wifi key and removing the slot: still finishes ----
 cfg=onHome(); assert(stashPreviousWifiCredentials(cfg,message));
 assert(saveWifiConfigJson(R"({"ssid":"Office","password":"office-secret","clearPassword":false,"hostname":"my-card"})",cfg,message));
 failWriteAfter=1; // the wifi key write succeeds, the slot removal fails
 assert(!restorePreviousWifiCredentials(&cfg,message));
 failWriteAfter=-1;
 assert(previousWifiCredentialsStashed() && parse(nvs[NVS_WIFI_KEY])["ssid"]=="Home");
 RuntimeConfig again; overlayNvsWifiForTest(again);
 assert(again.wifi.ssid=="Home" && again.wifi.proven && !previousWifiCredentialsStashed());

 // ---- Power cut after the slot is written, before the new key: same credentials, no harm ----
 cfg=onHome(); assert(stashPreviousWifiCredentials(cfg,message));
 RuntimeConfig bootNow; overlayNvsWifiForTest(bootNow);
 assert(bootNow.wifi.ssid=="Home" && bootNow.wifi.proven && !previousWifiCredentialsStashed());

 // ---- A kept slot that cannot be written stops the change ----
 cfg=onHome(); nvs.erase(NVS_WIFI_PREVIOUS_KEY); failWriteAfter=0;
 assert(!stashPreviousWifiCredentials(cfg,message) && !previousWifiCredentialsStashed());
 failWriteAfter=-1; assert(parse(nvs[NVS_WIFI_KEY])["ssid"]=="Home");
 // Credentials that never reached a network are not kept.
 cfg=onHome(); cfg.wifi.proven=false; assert(!stashPreviousWifiCredentials(cfg,message) && !previousWifiCredentialsStashed());
 // A damaged slot is removed rather than retried at every boot.
 nvs[NVS_WIFI_PREVIOUS_KEY]="{broken"; cfg=onHome();
 assert(!restorePreviousWifiCredentials(&cfg,message) && !previousWifiCredentialsStashed() && cfg.wifi.ssid=="Home");
 nvs[NVS_WIFI_PREVIOUS_KEY]=R"({"ssid":"","password":"x"})";
 assert(!restorePreviousWifiCredentials(&cfg,message) && !previousWifiCredentialsStashed());
 assert(discardPreviousWifiCredentials());

 // ---- The card name: own key, validated, survives everything but a factory reset ----
 seedProject(); written.clear();
 assert(runtimeCardName()=="");
 assert(runtimeSetCardName("  Hallway wall  ",message) && runtimeCardName()=="Hallway wall" && nvs[NVS_CARD_NAME_KEY]=="Hallway wall");
 assert(runtimeSetCardName("Caf\\xC3\\xA9 \\xE2\\x9C\\xA8",message) && runtimeCardName()=="Caf\\xC3\\xA9 \\xE2\\x9C\\xA8");
 assert(runtimeSetCardName(String(32,'a'),message));
 assert(!runtimeSetCardName(String(33,'a'),message) && runtimeCardName()==String(32,'a')); // rejected, unchanged
 assert(!runtimeSetCardName("bad\\nname",message) && !runtimeSetCardName("bad\\x01name",message) && !runtimeSetCardName("\\xC3(",message));
 assert(!runtimeSetCardName("\\xE2\\x80\\xAE" "evil",message)); // bidi override
 assert(runtimeCardName()==String(32,'a'));
 for (const String& key : written) assert(key==NVS_CARD_NAME_KEY);
 failWriteAfter=0; assert(!runtimeSetCardName("Other",message) && runtimeCardName()==String(32,'a')); failWriteAfter=-1;
 assertProjectUntouched(); // saving a name touches no project key
 assert(runtimeSetCardName("   ",message) && runtimeCardName()=="" && !nvs.count(NVS_CARD_NAME_KEY));
 return 0;
}
`);
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-Wno-unused-function', '-I' + json, join(dir, 'test.cpp'), '-o', join(dir, 'test')], { stdio: 'inherit' });
  execFileSync(join(dir, 'test'), { stdio: 'inherit' });
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log('USB Wi-Fi change storage, fallback and card name tests passed');
