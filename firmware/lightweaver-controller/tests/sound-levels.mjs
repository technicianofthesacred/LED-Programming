// F4: sound levels. The smoothing, frame and body parsers run on a host
// (sound-levels.cpp); the card page bridge's relay is evaluated for real; the
// WebSocket, HTTP route, render tick and capability are pinned by source.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import vm from 'node:vm';

const here = import.meta.dirname;
const root = resolve(here, '..');
const read = (name) => readFileSync(resolve(root, name), 'utf8');
const code = (source) => source.replace(/\/\/[^\n]*/g, '');

const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-sound-levels-'));
try {
  const binary = resolve(temp, 'sound-levels');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(here, 'sound-levels.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// --- WebSocket :81 binary frame ---------------------------------------------
const ws = read('src/LightweaverWledWebSocket.cpp');
assert.match(ws, /case WStype_BIN:[\s\S]*?lightweaver::soundLevelsAcceptFrame\(payload, static_cast<uint32_t>\(length\), millis\(\)\);[\s\S]*?break;/);
assert.match(ws, /validateWsOrigin/, 'the handshake Origin gate is untouched');

// --- Card page bridge: levels become the binary frame ------------------------
const web = read('src/LightweaverWeb.cpp');
const bridgeStart = web.indexOf('String studioBridgeScript()');
assert.notEqual(bridgeStart, -1);
const regionStart = web.indexOf('"let lwLevelSeq=0;"', bridgeStart);
const regionEnd = web.indexOf("window.addEventListener('message',async ev=>{", regionStart);
assert.ok(regionStart > 0 && regionEnd > regionStart, 'the bridge defines the levels relay');
const region = web.slice(regionStart, regionEnd).split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
const emitted = [...region.matchAll(/"(?:\\.|[^"\\])*"/g)].map((m) => JSON.parse(m[0])).join('');
const relay = emitted;
const bridgeEnd = web.indexOf('String ', bridgeStart + 20);
const emittedAll = [...web.slice(regionStart, regionStart + 30000).split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n').matchAll(/"(?:\\.|[^"\\])*"/g)].map((m) => { try { return JSON.parse(m[0]); } catch (_) { return m[0].slice(1, -1); } }).join('');
const plain = (value) => JSON.parse(JSON.stringify(value));
const sent = [];
const retries = [];
const context = {
  lwBridgeError: (code, message) => Object.assign(new Error(message), { code }),
  lwFrameRetryLater: () => retries.push(1),
  lwFrameWs: { readyState: 1, bufferedAmount: 0, send: (b) => sent.push([...b]) },
  Uint8Array,
};
vm.runInNewContext(`${relay};globalThis.levels=lwLevelsSend`, context);
assert.deepEqual(plain(context.levels({ levels: [255, 128.4, 3] })), { relayed: true, reason: '' });
assert.deepEqual(sent[0], [76, 83, 1, 1, 255, 128, 3, 0], "'L','S',1,seq,bass,mid,hi,0");
context.levels({ levels: [-5, 1e9, 'x'] });
assert.deepEqual(sent[1], [76, 83, 1, 2, 0, 255, 0, 0], 'out-of-range and junk are clamped to bytes');
for (let i = 0; i < 300; i++) context.levels({ levels: [1, 2, 3] });
assert.equal(sent.at(-1)[3], (302) & 255, 'the sequence byte wraps');
assert.throws(() => context.levels({ levels: [1, 2] }), (e) => e.code === 'invalid-payload');
assert.throws(() => context.levels({}), (e) => e.code === 'invalid-payload');
context.lwFrameWs.bufferedAmount = 9000;
assert.deepEqual(plain(context.levels({ levels: [1, 2, 3] })), { relayed: false, reason: 'relay-congested' });
context.lwFrameWs.bufferedAmount = 0;
context.lwFrameWs.readyState = 0;
assert.deepEqual(plain(context.levels({ levels: [1, 2, 3] })), { relayed: false, reason: 'relay-connecting' });
context.lwFrameWs.readyState = 3;
assert.equal(context.levels({ levels: [1, 2, 3] }).reason, 'relay-not-open');
assert.equal(retries.length, 1, 'a closed socket reconnects through the one backoff gate');
context.lwFrameWs = null;
assert.equal(context.levels({ levels: [1, 2, 3] }).reason, 'relay-not-open');
const count = sent.length;
context.lwFrameWs = { readyState: 1, bufferedAmount: 0, send: () => { throw new Error('closed'); } };
assert.equal(context.levels({ levels: [1, 2, 3] }).reason, 'relay-send-failed');
assert.equal(sent.length, count);
assert.match(emittedAll, /else if\(m\.type==='levels'\)\{const sent=lwLevelsSend\(m\.payload\|\|\{\}\)/, 'the bridge answers a levels message');
// The light.mandalacodes.com client opener still has its short allowlist.
assert.match(emittedAll, /\['status','ping','patterns','zones','control','client-playlist','client-pattern','firmware-info'\]\.includes\(m\.type\)/);

// --- HTTP fallback -----------------------------------------------------------
assert.match(web, /constexpr size_t LW_MAX_SOUND_LEVELS_BODY_BYTES = lightweaver::kSoundLevelsHttpMaxBodyBytes;/);
assert.match(web, /server\.on\("\/api\/sound\/levels", HTTP_OPTIONS, handleOptions\);\s*server\.addHandler\(new BoundedSoundLevelsRequestHandler\(\)\);/,
  'the route registers its private-network preflight and its bounded handler');
assert.match(web, /canHandle\(HTTPMethod method, String uri\) override \{\s*return method == HTTP_POST && uri == "\/api\/sound\/levels";/);
assert.match(web, /canRaw\(String uri\) override \{ return uri == "\/api\/sound\/levels"; \}/);
const rawHandler = code(web.slice(web.indexOf('void handleSoundLevelsRaw('), web.indexOf('void handleSoundLevelsPost()')));
assert.match(rawHandler, /clientContentLength\(\) > LW_MAX_SOUND_LEVELS_BODY_BYTES[\s\S]*?server\.send\(413/, 'over 64 bytes is refused from the headers');
assert.match(rawHandler, /soundLevelsRequestBodyLength \+ raw\.currentSize > LW_MAX_SOUND_LEVELS_BODY_BYTES/);
const postHandler = code(web.slice(web.indexOf('void handleSoundLevelsPost()'), web.indexOf('class BoundedSoundLevelsRequestHandler')));
assert.match(postHandler, /sendCors\(\)/, 'the same exact-origin CORS and private-network headers as every write');
assert.match(postHandler, /soundLevelsParseJson\(/);
assert.match(postHandler, /soundLevels\(\)\.accept\(/);
assert.doesNotMatch(postHandler, /OwnerCapability|owner-session|button|touch|prefs|save/i, 'no capability, no touch, nothing stored (THINKING 2026-11-23)');
assert.match(code(web.slice(web.indexOf('void sendCors()'), web.indexOf('void handleOptions()'))), /Access-Control-Allow-Private-Network/);

// --- Render tick, capability -------------------------------------------------
const main = read('src/main.cpp');
const renderCurrentLook = main.slice(main.indexOf('bool renderCurrentLook(bool force) {'), main.indexOf('// A mirroring zone draws no pattern'));
assert.equal((renderCurrentLook.match(/soundLevels\(\)\.tick\(now\)/g) || []).length, 1, 'ticked once per frame');
assert.ok(renderCurrentLook.indexOf('soundLevels().tick(now)') < renderCurrentLook.indexOf('renderZone('), 'ticked before any zone draws');
assert.doesNotMatch(code(read('src/LightweaverShapePatterns.cpp')), /soundLevels|millis|micros/, 'the maths never reads a clock or the sound state');
for (const file of ['src/LightweaverStorage.cpp', 'src/main.cpp']) {
  assert.match(read(file), /doc\["capabilities"\]\["soundLevels"\] = LW_SOUND_LEVELS_VERSION;/, `${file} reports soundLevels`);
}
assert.match(read('src/LightweaverZoneSymmetry.h'), /LW_SOUND_LEVELS_VERSION = 1;/);

console.log('sound-levels tests passed');
