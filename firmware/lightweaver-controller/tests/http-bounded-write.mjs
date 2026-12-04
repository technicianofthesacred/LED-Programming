// Project-sized HTTP replies must not crash or garble the card.
//
// Bench card, firmware 1.4.0 dev, 2026-12-04: with 12 or more looks,
// GET /api/patterns reset the card through the 8 s task watchdog. Two causes:
// (1) the reply's JsonDocument lived in internal RAM (every malloc of 4 KB or
// less does), which drained it to 240 bytes free, so lwIP had no packet
// buffers and the framework's WiFiClient::write waited 10 x 1 s on a socket
// that could take nothing; (2) past 65,535 bytes the reply came out garbled,
// because the core's String::changeBuffer keeps the old length in a uint16_t.
//
// The fix, pinned here:
// - every reply byte goes through ClientGuardedWebServer's bounded, sliced
//   write (LightweaverHttpBoundedWrite.h, run below against a model socket);
// - project-scaled JsonDocuments are allocated in PSRAM (LightweaverPsramJson.h);
// - project-scaled JSON replies are streamed with sendJsonDocument, never
//   built into one String and passed to server.send.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (name) => readFileSync(resolve(root, 'src', name), 'utf8');
const web = read('LightweaverWeb.cpp');
const storage = read('LightweaverStorage.cpp');
const main = read('main.cpp');
const repository = read('LightweaverProjectRepository.cpp');
const bounded = read('LightweaverHttpBoundedWrite.h');
const code = (source) => source.replace(/\/\/[^\n]*/g, '');

// Body of the function whose definition line names `name(`.
function functionBody(source, name, file) {
  const lines = source.split('\n');
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = lines.findIndex(line => new RegExp(`^[A-Za-z].*[ *&]${escaped}\\(`).test(line) && !/;\s*$/.test(line));
  assert.notEqual(start, -1, `${file}: ${name} not found`);
  let end = start;
  while (end < lines.length && lines[end] !== '}') end++;
  return code(lines.slice(start, end + 1).join('\n'));
}

// --- Every reply byte is written in bounded slices ---------------------------
const guarded = web.slice(web.indexOf('class ClientGuardedWebServer'), web.indexOf('ClientGuardedWebServer server;'));
assert.match(guarded, /size_t _currentClientWrite\(const char\* b, size_t l\) override \{\s*return boundedWrite\(/,
  'WebServer replies go through the bounded write');
assert.match(guarded, /size_t _currentClientWrite_P\(PGM_P b, size_t l\) override \{[\s\S]*?return boundedWrite\(/,
  'send_P replies go through the bounded write');
assert.match(guarded, /lwBoundedWrite\(socket, data, len\)/, 'the server uses the shipped bounded write loop');
assert.match(guarded, /lwip_send\(fd, data, len, MSG_DONTWAIT\)/, 'the socket write never blocks');
assert.match(guarded, /void feed\(\) \{ esp_task_wdt_reset\(\); \}/, 'waiting feeds the task watchdog');
assert.match(guarded, /if \(result\.end != LwBoundedWriteEnd::Complete\) _currentClient\.stop\(\);/,
  'a write that gives up closes the connection');
assert.match(bounded, /static_assert\(kLwHttpWriteStallMs < 8000 && kLwHttpWriteTotalMs < 8000/,
  'the write gives up inside the 8 s watchdog');

// --- Project-scaled JSON replies are streamed ---------------------------------
const sender = functionBody(web, 'sendJsonDocument', 'LightweaverWeb.cpp');
assert.match(sender, /measureJson\(doc\)/, 'Content-Length comes from measureJson');
assert.match(sender, /sendHeadersForBody\(code, "application\/json", length\)/, 'headers carry the measured length');
assert.match(sender, /serializeJson\(doc, writer\)/, 'the body is serialized straight to the client');
assert.doesNotMatch(sender, /\bString\b/, 'no String holds the body (it wraps past 65,535 bytes)');
for (const handler of ['handlePatterns', 'sendClientPattern', 'handleClientPlaylistGet']) {
  const body = functionBody(web, handler, 'LightweaverWeb.cpp');
  assert.match(body, /sendJsonDocument\(200, doc\);/, `${handler} streams its reply`);
  assert.doesNotMatch(body, /serializeJson\(doc, (out|body)\)/, `${handler} does not build its reply as one String`);
}

// --- Project-scaled documents live in PSRAM -----------------------------------
const psram = {
  'LightweaverWeb.cpp': [web, ['handlePatterns', 'handleClientPlaylistGet', 'handleFirmwareInfo', 'handleStatus',
    'sendClientPattern', 'handleWiringCandidate', 'appendTargetedZoneControlAcknowledgement',
    'handleClientPatternPost', 'handleClientPlaylistPost', 'handleConfigPost']],
  'LightweaverStorage.cpp': [storage, ['loadJsonString', 'upgradeLegacyNvsWiringDigest',
    'validateRuntimeConfigJsonStrict', 'runtimeStatusJson', 'runtimeWiringSafetyStatusJson', 'clientPlaylistJson',
    'calculateWiringDigest', 'loadClientPatterns', 'loadClientPlaylist', 'saveClientPattern', 'saveClientPlaylist',
    'loadSavedLookTuning']],
  'main.cpp': [main, ['runtimeFirmwareInfo', 'runtimePlaylistStatusJson', 'runtimeWiringSafetyStatus', 'runtimeZonesJson']],
  'LightweaverProjectRepository.cpp': [repository, ['LightweaverProjectRepository::loadHead', 'handleProjectMutation',
    'handleProjectList']],
};
for (const [file, [source, names]] of Object.entries(psram)) {
  assert.match(source, /#include "LightweaverPsramJson\.h"/, `${file} includes the PSRAM allocator`);
  for (const name of names) {
    const body = functionBody(source, name, file);
    assert.doesNotMatch(body, /\bJsonDocument \w+;/, `${file} ${name}: every JsonDocument is allocated in PSRAM`);
    assert.match(body, /JsonDocument \w+\(lwPsramJsonAllocator\(\)\);/, `${file} ${name} declares a PSRAM document`);
  }
}

// --- Run the shipped header ----------------------------------------------------
const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-http-bounded-write-'));
try {
  const binary = resolve(temp, 'http-bounded-write');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(root, 'src'),
    resolve(import.meta.dirname, 'http-bounded-write.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log('http-bounded-write tests passed');
