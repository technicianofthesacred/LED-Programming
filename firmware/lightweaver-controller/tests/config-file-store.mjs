// The playable project lives in a file per slot (firmware 1.4.0), so a project
// can be up to 65,536 bytes instead of the 3,968 the 20 KB NVS partition
// allows. config-file-store.cpp runs the shipped LightweaverConfigFileStore.h
// against a model filesystem and a model NVS that can lose power at any step:
// the file wins over NVS, the first save migrates and removes the NVS copy, a
// power cut at any step of a save or a removal leaves one whole project, a
// failed verify or rename keeps the old one, a card with no mounted filesystem
// falls back to NVS, a card that saved a file but cannot mount it never looks
// blank, and a 60,000-byte project round-trips.
//
// The assertions below pin the card source to that header: every slot access
// goes through it, the limit reported and the limit enforced come from the
// same room, clear-project and factory reset remove the files, and the HTTP
// body is sized from the request rather than a fixed 3,983-byte array.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (name) => readFileSync(resolve(root, 'src', name), 'utf8');
const storage = read('LightweaverStorage.cpp');
const storageHeader = read('LightweaverStorage.h');
const store = read('LightweaverConfigFileStore.h');
const main = read('main.cpp');
const web = read('LightweaverWeb.cpp');
const repository = read('LightweaverProjectRepository.cpp');
const repositoryHeader = read('LightweaverProjectRepository.h');
const contract = read('LightweaverHardwareContract.h');
const code = (source) => source.replace(/\/\/[^\n]*/g, '');
const between = (source, start, end) => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing ${end} after ${start}`);
  return source.slice(from, to);
};

// --- The contract number -----------------------------------------------------
assert.match(contract, /constexpr uint32_t LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES = 65536;/);
assert.match(contract, /constexpr uint16_t LW_CARD_HARDWARE_CONFIG_CAPACITY_BYTES = 3968;/,
  'the NVS limit stays what older cards accept');

// --- Every slot access goes through the file store --------------------------
assert.match(storage, /#include "LightweaverConfigFileStore\.h"/);
for (const call of ['readSlotProject', 'writeSlotProject', 'slotProjectStored', 'removeSlotProject']) {
  assert.match(storage, new RegExp(`lightweaver::${call}\\(configFs\\(\\), prefs, slot, slotBlobKey\\(slot\\), slotStringKey\\(slot\\)`),
    `${call} must be the one way a slot is touched`);
}
for (const direct of ['readProject', 'writeProject', 'projectStored', 'removeProject']) {
  assert.doesNotMatch(code(storage), new RegExp(`lightweaver::${direct}\\(`),
    `LightweaverStorage.cpp must not reach the NVS slot layer (${direct}) around the file store`);
}
// The file store is reached only through the repository's never-format mount.
assert.match(storage, /fs::FS\* configFs\(\) \{ return lightweaverConfigFilesystem\(\); \}/);
assert.doesNotMatch(storage, /LittleFS/);
const mountFn = between(repository, 'fs::FS* lightweaverConfigFilesystem() {', '\n}\n');
assert.match(mountFn, /LittleFS\.begin\(false\)/);
assert.doesNotMatch(code(mountFn), /begin\(true\)|format/i, 'the config mount must never format');
assert.match(repositoryHeader, /fs::FS\* lightweaverConfigFilesystem\(\);/);

// --- Write order: temp, verify, rename, then NVS ----------------------------
const writeFile = between(store, 'size_t writeConfigSlotFile(', '\ntemplate');
const order = ['fs.open(temp, "w")', 'configFileMatches(fs, temp', 'fs.rename(temp, configSlotPath(slot))'];
let at = -1;
for (const step of order) {
  const next = writeFile.indexOf(step);
  assert.ok(next > at, `${step} must come after the previous step of a slot write`);
  at = next;
}
assert.doesNotMatch(code(writeFile), /remove\(configSlotPath/,
  'the live slot file is never removed before the rename replaces it');
const writeSlot = between(store, 'size_t writeSlotProject(', '\ntemplate');
assert.ok(writeSlot.indexOf('writeConfigSlotFile') < writeSlot.indexOf('removeProject(prefs'),
  'the NVS copy goes only after the file is committed');
assert.match(store, /BENCH-VERIFY/);

// --- One limit, reported and enforced ----------------------------------------
assert.match(storage, /size_t runtimeConfigStorageLimitBytes\(\) \{[\s\S]*?lightweaver::projectRoomBytes\(nvsFreeEntries\(\), NVS_STRING_LIMIT\)[\s\S]*?configFileRoomNow\(\)/,
  'the reported limit is the NVS room on an NVS card and the filesystem room on a file card');
const saveBody = between(storage, 'bool saveRuntimeConfigJson(', 'bool suppressSdProjectAutorunAfterFactoryReset(');
const stageBody = between(storage, 'bool stageRuntimeConfigJson(', 'bool activateStagedRuntimeConfig(');
for (const [name, body] of [['save', saveBody], ['stage', stageBody]]) {
  assert.match(body, /runtimeConfigFitsStorage\(json, message,/, `${name} checks the room before parsing`);
  assert.ok(body.indexOf('runtimeConfigFitsStorage') < body.indexOf('new (std::nothrow) RuntimeConfig'),
    `${name} refuses an oversized project before any allocation`);
  assert.doesNotMatch(body, /json\.length\(\) > NVS_STRING_LIMIT/,
    `${name} no longer caps the project at the NVS limit when it is saved as a file`);
}
const fits = between(storage, 'static bool runtimeConfigFitsStorage(', '\n}\n');
assert.match(fits, /config too large for card storage \(/);
assert.match(fits, /" bytes, max " \+ limit \+ "\)"/);
assert.match(storage, /case lightweaver::ConfigStoreMode::File: return configFileRoomNow\(\);/);
assert.match(storage, /case lightweaver::ConfigStoreMode::Nvs: return NVS_STRING_LIMIT;/);
for (const [name, source] of [['LightweaverStorage.cpp', storage], ['main.cpp', main]]) {
  assert.match(source, /doc\["limits"\]\["configStore"\] = runtimeConfigStoreName\(\);/, `${name} reports limits.configStore`);
  assert.match(source, /doc\["capabilities"\]\["configFileStore"\] = lightweaver::kConfigFileStoreVersion;/,
    `${name} advertises capabilities.configFileStore`);
}
assert.match(store, /constexpr uint8_t kConfigFileStoreVersion = 1;/);
assert.match(storageHeader, /const char\* runtimeConfigStoreName\(\);/);

// The small NVS records keep the full project reservation only while the
// project still needs NVS room.
const clientRoom = between(storage, 'bool clientRecordLeavesProjectRoom(', '\n}\n');
assert.match(clientRoom, /ConfigStoreMode::File\s*\?\s*NVS_SMALL_RECORD_RESERVE_BYTES\s*:\s*NVS_STRING_LIMIT/);

// --- Erasing the project erases the files ------------------------------------
const clear = between(storage, 'bool clearRuntimeProjectStorage(String& message)', 'bool clearRuntimeConfigFiles(');
assert.ok(clear.indexOf('NVS_CANDIDATE_STATE_KEY') < clear.indexOf('removeAllConfigSlotFiles'),
  'clear-project removes bootable markers before the project files');
assert.match(clear, /ConfigStoreMode::Unavailable[\s\S]*nothing was cleared/,
  'clear-project refuses before touching anything when the files are out of reach');
const reset = between(main, 'FactoryResetResult runtimeFactoryReset() {', 'bool runtimeFinalizeFactoryResetRadio(');
assert.ok(reset.indexOf('clearRuntimeConfigFiles(') !== -1 &&
  reset.indexOf('clearRuntimeConfigFiles(') < reset.indexOf('prefs.clear()'),
  'factory reset removes the project files before NVS (and with it the slot pointers) is erased');

// --- The HTTP body ------------------------------------------------------------
assert.doesNotMatch(web, /uint8_t runtimeRequestBody\[/, 'no fixed 3,983-byte body array');
assert.match(web, /heap_caps_malloc\(bytes \+ 1, MALLOC_CAP_SPIRAM \| MALLOC_CAP_8BIT\)/);
assert.match(web, /if \(!buffer\) buffer = malloc\(bytes \+ 1\);/);
const raw = between(web, 'void handleRuntimeRequestRaw(', 'class BoundedRuntimeRequestHandler');
const start = raw.slice(raw.indexOf('RAW_START'), raw.indexOf('RAW_WRITE'));
assert.ok(start.indexOf('releaseRuntimeRequestBody()') < start.indexOf('runtimeRequestExpectedLength > runtimeRequestBodyLimit'),
  'a new request frees any earlier body first');
assert.ok(start.indexOf('runtimeRequestExpectedLength > runtimeRequestBodyLimit') <
  start.indexOf('allocateRuntimeRequestBody(runtimeRequestExpectedLength)'),
  'Content-Length is checked against the limit before anything is allocated');
assert.match(raw.slice(raw.indexOf('RAW_ABORTED')), /releaseRuntimeRequestBody\(\);/);
for (const handler of ['void handleConfigPost()', 'void handleWiringCandidate()']) {
  const body = between(web, handler, '\n}\n');
  assert.match(body, /RuntimeRequestBodyRelease bodyRelease;/, `${handler} frees the body on every return`);
}

// --- Run the shipped header ---------------------------------------------------
const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-config-file-store-'));
try {
  const binary = resolve(temp, 'config-file-store');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(import.meta.dirname, 'host-stubs'),
    '-I', resolve(root, 'src'),
    resolve(import.meta.dirname, 'config-file-store.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log('config-file-store tests passed');
