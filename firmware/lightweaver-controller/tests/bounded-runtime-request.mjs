import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = readFileSync(new URL('../src/LightweaverWeb.cpp', import.meta.url), 'utf8');
const parserGuard = readFileSync(new URL('../scripts/guard-webserver-control-body.py', import.meta.url), 'utf8');
const platformio = readFileSync(new URL('../platformio.ini', import.meta.url), 'utf8');

// Firmware 1.4.0: a project is up to the config file store's 65,536 bytes
// (LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES), no longer the 3,968-byte NVS
// limit, and the body buffer is allocated from Content-Length at RAW_START
// instead of being a fixed array. The protections are the same: no allocation
// before the declared length is checked, nothing past the declared length is
// accepted, and a partial body is refused.
const CONFIG_LIMIT = 65536;
const CANDIDATE_LIMIT = CONFIG_LIMIT + 14;

function receiveBoundedBody(declaredLength, chunks, limit = CONFIG_LIMIT) {
  if (!Number.isInteger(declaredLength) || declaredLength <= 0) return { ok: false, reason: 'length-required', allocated: 0 };
  if (declaredLength > limit) return { ok: false, reason: 'too-large', allocated: 0 };
  const buffer = new Uint8Array(declaredLength + 1);
  let received = 0;
  for (const size of chunks) {
    if (received + size > limit || received + size > declaredLength) {
      return { ok: false, reason: 'too-large', allocated: buffer.byteLength };
    }
    received += size;
  }
  if (received !== declaredLength) return { ok: false, reason: 'partial', allocated: buffer.byteLength };
  return { ok: true, received, allocated: buffer.byteLength };
}

assert.deepEqual(receiveBoundedBody(CONFIG_LIMIT + 1, [1]), { ok: false, reason: 'too-large', allocated: 0 });
assert.deepEqual(receiveBoundedBody(0, [100]), { ok: false, reason: 'length-required', allocated: 0 });
assert.equal(receiveBoundedBody(CONFIG_LIMIT, [16384, 16384, 16384, 16384]).ok, true);
assert.equal(receiveBoundedBody(CONFIG_LIMIT, [CONFIG_LIMIT + 1]).ok, false);
assert.equal(receiveBoundedBody(100, [40, 40]).reason, 'partial');
assert.equal(receiveBoundedBody(100, [60, 41]).reason, 'too-large');
assert.equal(receiveBoundedBody(100, [100]).allocated, 101, 'a small request costs only its own size');

function preParserGuard(path, contentType, contentLength) {
  const limit = path === '/api/wiring/candidate' ? CANDIDATE_LIMIT : CONFIG_LIMIT;
  const mediaType = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') return { status: 415, allocated: 0 };
  if (!contentLength) return { status: 411, allocated: 0 };
  if (contentLength > limit) return { status: 413, allocated: 0 };
  return { status: 0, allocated: contentLength + 1 };
}
assert.deepEqual(preParserGuard('/api/config', 'multipart/form-data; boundary=x', 40), { status: 415, allocated: 0 });
assert.deepEqual(preParserGuard('/api/wiring/candidate', 'application/x-www-form-urlencoded', 40), { status: 415, allocated: 0 });
assert.deepEqual(preParserGuard('/api/config', 'application/json', 0), { status: 411, allocated: 0 });
assert.deepEqual(preParserGuard('/api/config', 'application/json', CONFIG_LIMIT + 1), { status: 413, allocated: 0 });

const envelopeOverhead = Buffer.byteLength('{"candidate":}');
assert.equal(envelopeOverhead, 14);
const validConfigBase = { led: { outputs: [{ pin: 16, pixels: 1 }] }, pad: '' };
const validConfigOverhead = Buffer.byteLength(JSON.stringify(validConfigBase));
const exactConfig = JSON.stringify({ ...validConfigBase, pad: 'a'.repeat(CONFIG_LIMIT - validConfigOverhead) });
const oversizedConfig = JSON.stringify({ ...validConfigBase, pad: 'a'.repeat(CONFIG_LIMIT + 1 - validConfigOverhead) });
assert.equal(Buffer.byteLength(exactConfig), CONFIG_LIMIT);
assert.equal(Buffer.byteLength(oversizedConfig), CONFIG_LIMIT + 1);
assert.equal(receiveBoundedBody(Buffer.byteLength(exactConfig), [CONFIG_LIMIT], CONFIG_LIMIT).ok, true, 'an exact maximum raw config must pass');
assert.equal(receiveBoundedBody(Buffer.byteLength(oversizedConfig), [CONFIG_LIMIT + 1], CONFIG_LIMIT).ok, false, 'a raw config one byte over policy must fail');
assert.equal(receiveBoundedBody(CONFIG_LIMIT + envelopeOverhead, [CANDIDATE_LIMIT], CANDIDATE_LIMIT).ok, true,
  'the candidate route must reserve exactly the fixed wrapper overhead');
assert.equal(receiveBoundedBody(CONFIG_LIMIT + 1 + envelopeOverhead, [CANDIDATE_LIMIT + 1], CANDIDATE_LIMIT).ok, false,
  'the wrapper must not make a candidate one byte over the limit acceptable');
assert.equal(canonicalCandidateEnvelope(`{"candidate":${exactConfig}}`), true);

function canonicalCandidateEnvelope(body) {
  const parsed = JSON.parse(body);
  if (!parsed || Array.isArray(parsed) || Object.keys(parsed).length !== 1 || !parsed.candidate || Array.isArray(parsed.candidate)) return false;
  return body === `{"candidate":${JSON.stringify(parsed.candidate)}}`;
}

const utf8Config = JSON.stringify({ label: '灯'.repeat(100) });
const utf8Envelope = `{"candidate":${utf8Config}}`;
assert.equal(Buffer.byteLength(utf8Envelope), Buffer.byteLength(utf8Config) + envelopeOverhead,
  'limits must count UTF-8 bytes rather than JavaScript characters');
assert.equal(canonicalCandidateEnvelope(utf8Envelope), true);
assert.equal(canonicalCandidateEnvelope(` {"candidate":${utf8Config}}`), false, 'outer whitespace is not a valid size bypass');
assert.equal(canonicalCandidateEnvelope(`{"candidate": ${utf8Config}}`), false, 'wrapper whitespace is not accepted');
assert.equal(canonicalCandidateEnvelope(`{"candidate":${utf8Config},"extra":true}`), false, 'unknown envelope fields are rejected');
const utf8Base = '灯'.repeat(1000);
const utf8BaseJson = JSON.stringify({ ...validConfigBase, pad: utf8Base });
const exactUtf8Config = JSON.stringify({
  ...validConfigBase,
  pad: utf8Base + 'a'.repeat(CONFIG_LIMIT - Buffer.byteLength(utf8BaseJson)),
});
assert.equal(Buffer.byteLength(exactUtf8Config), CONFIG_LIMIT);
assert.equal(canonicalCandidateEnvelope(`{"candidate":${exactUtf8Config}}`), true,
  'an exact maximum-size UTF-8 config must pass in the fixed candidate envelope');

assert.match(web, /constexpr size_t LW_MAX_RUNTIME_REQUEST_BODY_BYTES\s*=\s*65536/);
assert.match(web, /static_assert\(LW_MAX_RUNTIME_REQUEST_BODY_BYTES == LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES/);
assert.doesNotMatch(web, /uint8_t runtimeRequestBody\[/, 'the body buffer is sized per request, not a fixed array');
assert.match(web, /allocateRuntimeRequestBody\(runtimeRequestExpectedLength\)/);
assert.match(web, /constexpr size_t LW_CANDIDATE_ENVELOPE_BYTES\s*=\s*14/);
assert.match(web, /LW_MAX_CANDIDATE_REQUEST_BODY_BYTES\s*=\s*LW_MAX_RUNTIME_REQUEST_BODY_BYTES\s*\+\s*LW_CANDIDATE_ENVELOPE_BYTES/);
assert.match(web, /class BoundedRuntimeRequestHandler/);
assert.match(web, /uri == "\/api\/config"[\s\S]*uri == "\/api\/wiring\/candidate"/);
assert.match(web, /clientContentLength\(\)[\s\S]*LW_MAX_RUNTIME_REQUEST_BODY_BYTES/,
  'declared oversized bodies must be rejected on RAW_START');
assert.match(web, /runtimeRequestExpectedLength[\s\S]*runtimeRequestBodyLength/,
  'RAW_END must reject partial bodies that do not match Content-Length');
assert.match(web, /candidateJson\.length\(\)\s*\+\s*LW_CANDIDATE_ENVELOPE_BYTES/,
  'candidate parsing must verify exact serialized config bytes plus fixed wrapper overhead');
assert.match(web, /doc\.size\(\)\s*!=\s*1/,
  'candidate envelopes with unknown fields must fail closed');
assert.match(web, /server\.addHandler\(new BoundedRuntimeRequestHandler\(\)\)/);
assert.match(parserGuard, /application\/json/);
assert.match(parserGuard, /\/api\/config/);
assert.match(parserGuard, /\/api\/wiring\/candidate/);
assert.match(parserGuard, /isForm|multipart/);
assert.match(parserGuard, /isEncoded/);
assert.match(parserGuard, /_clientContentLength\s*==\s*0/);
assert.match(parserGuard, /LW_WEB_CONFIG_MAX_BODY_BYTES/);
assert.match(parserGuard, /LW_WEB_CANDIDATE_MAX_BODY_BYTES/);
assert.match(platformio, /-DLW_WEB_CONFIG_MAX_BODY_BYTES=65536/);
assert.match(platformio, /-DLW_WEB_CANDIDATE_MAX_BODY_BYTES=65550/);

for (const [name, next] of [
  ['handleConfigPost', 'readWiringRequest'],
  ['handleWiringCandidate', 'wiringActivationId'],
]) {
  const start = web.indexOf(`void ${name}(`);
  const end = web.indexOf(next, start + 1);
  const body = web.slice(start, end);
  assert.doesNotMatch(body, /server\.(?:arg|hasArg)\("plain"\)/,
    `${name} must not allow WebServer to allocate an ordinary plain request body`);
}

// Versioned requests must reach the same handler only after the receiver's
// identity check. Hook placement is part of the contract for raw transactions.
assert.match(parserGuard, /\/api\/exact\/v1\//);
assert.match(parserGuard, /EXACT_ROUTE_GUARD \+ HANDLER_SELECTION_ANCHOR/);
assert.match(parserGuard, /EXACT_HEADERS_GUARD \+ EARLY_CONTROL_GUARD \+ BODY_BRANCH_ANCHOR/);
assert.match(parserGuard, /EXACT_HEADERS_GUARD \+ NON_BODY_ARGUMENT_ANCHOR/);
assert.match(parserGuard, /admitLightweaverExactHttpRequest\(\*this, /);
const exactGate = web.slice(
  web.indexOf('bool admitLightweaverExactHttpRequest('),
  web.indexOf('void setupLightweaverWeb('),
);
assert.match(exactGate, /expectedCardId = web\.header\("X-Lightweaver-Card-Id"\)/);
assert.match(exactGate, /expectedBootId = web\.header\("X-Lightweaver-Boot-Id"\)/);
assert.match(exactGate, /cardId = runtimeCardId\(\)/);
assert.match(exactGate, /bootId = runtimeBootId\(\)/);
assert.match(exactGate, /Access-Control-Allow-Headers[\s\S]*X-Lightweaver-Card-Id,X-Lightweaver-Boot-Id/);
assert.match(exactGate, /if \(!routeRegistered\) \{\s+web\.send\(404/);

for (const filename of ['../src/LightweaverStorage.cpp', '../src/main.cpp']) {
  const source = readFileSync(new URL(filename, import.meta.url), 'utf8');
  assert.match(source, /doc\["capabilities"\]\["exactWrites"\]\["version"\] = lightweaver::kExactWriteProtocolVersion/);
}

const tempDir = mkdtempSync(join(tmpdir(), 'lightweaver-exact-write-'));
try {
  const sourcePath = join(tempDir, 'receiver.cpp');
  const executable = join(tempDir, 'receiver');
  writeFileSync(sourcePath, `
#include <cassert>
#include "LightweaverExactWritePolicy.h"

int main() {
  using lightweaver::ExactWriteResult;
  using lightweaver::exactWriteIdentity;
  constexpr const char* first = "lw-001000111234";
  constexpr const char* second = "lw-001000221234";
  assert(exactWriteIdentity(first, "boot-now", first, "boot-now") == ExactWriteResult::accepted);
  assert(exactWriteIdentity(first, "boot-now", second, "boot-now") == ExactWriteResult::wrongCard);
  assert(exactWriteIdentity(first, "boot-before", first, "boot-now") == ExactWriteResult::wrongBoot);
  assert(exactWriteIdentity("", "boot-now", first, "boot-now") == ExactWriteResult::identityRequired);
  assert(exactWriteIdentity(nullptr, "boot-now", first, "boot-now") == ExactWriteResult::identityRequired);
  assert(exactWriteIdentity(first, "", first, "boot-now") == ExactWriteResult::identityRequired);
  assert(exactWriteIdentity(first, "boot-now", first, "") == ExactWriteResult::identityRequired);
  assert(exactWriteIdentity("LW-001000111234", "boot-now", first, "boot-now") == ExactWriteResult::wrongCard);
}
`);
  const compiled = spawnSync(process.env.CXX || 'c++', [
    '-std=c++11', '-Wall', '-Wextra', '-Werror',
    '-I', fileURLToPath(new URL('../src/', import.meta.url)), sourcePath, '-o', executable,
  ], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.error?.message || compiled.stderr);
  const run = spawnSync(executable, [], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

console.log('bounded-runtime-request tests passed');
