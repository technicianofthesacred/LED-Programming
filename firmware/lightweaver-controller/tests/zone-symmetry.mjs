// Symmetry sides (lightweaver/todo/plans/symmetry-sides.md, "Card runtime
// config"): continuous zones, mirrorOf / mirrorFlip on zones and look zones,
// the capability flag, and the wiring that keeps mirrors out of stream paths.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-zone-symmetry-'));
try {
  const binary = resolve(temp, 'zone-symmetry');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(import.meta.dirname, 'host-stubs'),
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverPatterns.cpp'),
    resolve(root, 'src/LightweaverColorJourney.cpp'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(import.meta.dirname, 'zone-symmetry.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

const read = (file) => readFileSync(resolve(root, file), 'utf8');
const types = read('src/LightweaverTypes.h');
const storage = read('src/LightweaverStorage.cpp');
const main = read('src/main.cpp');
const web = read('src/LightweaverWeb.cpp');
const slice = (source, start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} .. ${end} must be present`);
  return source.slice(from, to);
};

// Stored as an index + flag bits, not strings, in both per-copy structs.
for (const struct of ['ZoneConfig', 'LookZoneConfig']) {
  const body = slice(types, `struct ${struct} {`, '};');
  assert.match(body, /uint8_t mirrorSource = LW_ZONE_NO_MIRROR;/, `${struct} stores the mirror source as an index`);
  assert.match(body, /uint8_t symmetryFlags = 0;/, `${struct} stores symmetry as flag bits`);
  assert.doesNotMatch(body, /String\s+mirrorOf/, `${struct} must not store mirrorOf as a String`);
}
assert.match(main, /static_assert\(sizeof\(ZoneConfig\) == 96/, 'ZoneConfig size is pinned');
assert.match(main, /static_assert\(sizeof\(LookZoneConfig\) == 68/, 'LookZoneConfig size is pinned');

// Parse + strict validation.
const applyJson = slice(storage, 'void applyJsonToConfig(', '\nbool loadJsonString(');
assert.match(applyJson, /zoneJson\["continuous"\] \| false\) zone\.symmetryFlags \|= LW_ZONE_FLAG_CONTINUOUS/);
assert.match(applyJson, /resolveZoneSymmetry\(doc, config\);/, 'mirrorOf resolves after the live zones are parsed');
assert.ok(applyJson.indexOf('resolveZoneSymmetry(doc, config);') > applyJson.indexOf('config.zoneCount++'),
  'mirrorOf must resolve against the final zone list');
const strict = slice(storage, 'bool validateRuntimeConfigJsonStrict(', '\nbool mountRuntimeSd(');
assert.ok(strict.indexOf('validateZoneSymmetryStrict(doc, parsed, message)') >
  strict.indexOf('validateKaleidoscopeMappingsStrict('),
  'symmetry validation runs on the parsed config, after kaleidoscope mappings are known');
const strictSymmetry = slice(storage, 'static bool validateZoneSymmetryStrict(', '\nvoid applyJsonToConfig(');
assert.match(strictSymmetry, /lwValidateZoneMirrors\(|zoneMirrorErrorMessage\(parsed, liveSources/,
  'live zones use the shared mirror rules');
assert.match(strictSymmetry, /zoneMirrorErrorMessage\(parsed, lookSources/, 'every saved look is validated as it will play');
assert.match(strictSymmetry, /cannot target continuous zone/, 'kaleidoscope on a continuous zone is refused');
assert.match(strictSymmetry, /mirrors unknown zone/);
assert.match(storage, /zone\.mirrorSource = LW_ZONE_NO_MIRROR;\n  zone\.symmetryFlags = 0;/, 'reset clears symmetry state');

// Render order: every source is drawn before any mirror copies it.
const renderCurrent = slice(main, 'bool renderCurrentLook(bool force) {', '\nbool renderSequenceFrame(');
const ownPass = renderCurrent.indexOf('renderZone(runtimeConfig.zones[i], i, now, speedScale)');
const mirrorPass = renderCurrent.indexOf('renderMirrorZone(runtimeConfig.zones[i], i)');
assert.ok(ownPass >= 0 && mirrorPass > ownPass, 'mirror pass must run after every source zone rendered');
assert.match(renderCurrent, /if \(activeZoneMirrorSource\[i\] != LW_ZONE_NO_MIRROR\) continue;/,
  'a mirroring zone renders no pattern of its own');
const renderZone = slice(main, 'bool renderZone(', '\nbool renderCurrentLook(');
assert.match(renderZone, /zone\.symmetryFlags & LW_ZONE_FLAG_CONTINUOUS[\s\S]*context\.logicalStart[\s\S]*context\.logicalCount/,
  'a continuous zone renders each range as a slice of one run');

// Internal rendering only: streams write leds[] directly and never mirror.
const mirrorCallers = main.match(/renderMirrorZone\(/g) || [];
assert.equal(mirrorCallers.length, 3, 'renderMirrorZone: one declaration, one definition, one call (renderCurrentLook)');
for (const file of ['src/LightweaverArtnet.cpp', 'src/LightweaverWledRealtime.cpp',
  'src/LightweaverHttpFrameStream.cpp', 'src/LightweaverWledWebSocket.cpp', 'src/LightweaverFrameSource.cpp']) {
  assert.doesNotMatch(read(file), /renderMirrorZone|lwCopyMirroredZone|activeZoneMirror|renderCurrentLook/,
    `${file} must never apply a zone mirror`);
}
const sequence = slice(main, 'bool renderSequenceFrame(bool force) {', '\nbool renderProceduralFrame(');
assert.doesNotMatch(sequence, /renderMirrorZone|lwCopyMirroredZone|activeZoneMirror/,
  'recorded sequences play exactly as recorded');

// Looks carry their own mirroring; applying a config resets it.
assert.match(slice(main, 'void applyLookToRuntimeZones(const LookConfig& look) {', '\n}'),
  /resolveActiveZoneMirrors\(runtimeConfig, &look\)/);
assert.match(slice(main, 'void applyRuntimeConfig(const RuntimeConfig& config) {', '\n}'),
  /resolveActiveZoneMirrors\(config, nullptr\)/);
assert.match(slice(main, 'void setup() {', 'void loop() {'),
  /currentLookIndex = findStartupLook\(\)[\s\S]*startLook\(currentLookIndex\)/,
  'a power cycle starts the configured look, which applies its own mirror state');
assert.doesNotMatch(slice(main, 'void setup() {', 'void loop() {'), /restoreLiveLookIfMatching/);

// Capability flag on both identity payloads.
const firmwareInfo = main.match(/String runtimeFirmwareInfo\(\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
const runtimeStatus = storage.match(/String runtimeStatusJson\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
for (const [source, name] of [[firmwareInfo, '/api/firmware-info'], [runtimeStatus, '/api/status']]) {
  assert.match(source, /doc\["capabilities"\]\["symmetrySides"\] = LW_SYMMETRY_SIDES_VERSION;/,
    `${name} must report capabilities.symmetrySides`);
}
assert.match(read('src/LightweaverZoneSymmetry.h'), /constexpr uint8_t LW_SYMMETRY_SIDES_VERSION = 1;/);
for (const [source, name] of [[firmwareInfo, '/api/firmware-info'], [runtimeStatus, '/api/status']]) {
  assert.match(source, /doc\["capabilities"\]\["layerArrangements"\] = LW_LAYER_ARRANGEMENTS_VERSION;/,
    `${name} must report capabilities.layerArrangements`);
}

// Layer arrangements: a source-only zone is parsed, never drawn, never
// mirrors, and reads back.
assert.match(applyJson, /zoneJson\["sourceOnly"\] \| false\) zone\.symmetryFlags \|= LW_ZONE_FLAG_SOURCE_ONLY/);
assert.match(strictSymmetry, /sourceOnly must be a boolean/);
assert.match(renderCurrent, /if \(lwZoneSourceOnly\(runtimeConfig\.zones\[i\]\)\) continue;[\s\S]*renderZone\(runtimeConfig\.zones\[i\], i, now, speedScale\)/,
  'a source-only zone draws nothing of its own');

// Readback: installed symmetry round-trips, and only when set.
const zonesJson = slice(main, 'String runtimeZonesJson() {', '\n}');
assert.match(zonesJson, /if \(z\.symmetryFlags & LW_ZONE_FLAG_CONTINUOUS\) obj\["continuous"\] = true;/);
assert.match(zonesJson, /obj\["mirrorOf"\] = runtimeConfig\.zones\[z\.mirrorSource\]\.id;/);
assert.match(zonesJson, /if \(lwZoneSourceOnly\(z\)\) obj\["sourceOnly"\] = true;/);
assert.match(web, /z\["mirrorOf"\] = cfg\.zones\[lookZone\.mirrorSource\]\.id;/);

// ---- Zone sets and frame readback (todo/plans/card-zone-sets.md) ----
const symmetryHeader = read('src/LightweaverZoneSymmetry.h');
assert.match(symmetryHeader, /constexpr uint8_t LW_LOOK_ZONE_SETS_VERSION = 1;/);
assert.match(symmetryHeader, /constexpr uint8_t LW_MAX_ZONE_SETS = 3;/);
assert.match(symmetryHeader, /constexpr uint16_t LW_FRAME_READBACK_MAX_COUNT = 2048;/);
assert.match(symmetryHeader, /constexpr uint8_t LW_FRAME_READBACK_VERSION = 1;/);

// Capabilities and limits on both identity payloads.
for (const [source, name] of [[firmwareInfo, '/api/firmware-info'], [runtimeStatus, '/api/status']]) {
  assert.match(source, /doc\["capabilities"\]\["lookZoneSets"\] = LW_LOOK_ZONE_SETS_VERSION;/,
    `${name} must report capabilities.lookZoneSets`);
  assert.match(source, /doc\["capabilities"\]\["frameReadback"\] = LW_FRAME_READBACK_VERSION;/,
    `${name} must report capabilities.frameReadback`);
  assert.match(source, /doc\["limits"\]\["zoneSets"\] = LW_MAX_ZONE_SETS;/,
    `${name} must report limits.zoneSets`);
}
assert.match(runtimeStatus, /doc\["zoneSet"\] = runtimeActiveZoneSet\(\);/, '/api/status reports the playing arrangement');
assert.match(zonesJson, /doc\["zoneSet"\] = activeZoneSet;/, '/api/zones reports the playing arrangement');

// Size pins: sets live inside every RuntimeConfig copy.
assert.match(main, /static_assert\(sizeof\(ZoneSetZone\) == sizeof\(String\) \+ 28/, 'ZoneSetZone size is pinned');
assert.match(main, /static_assert\(LW_MAX_ZONE_SETS == 3/, 'three extra arrangements are pinned');
assert.match(slice(types, 'struct ZoneSetZone {', '};'), /uint8_t mirrorSource = LW_ZONE_NO_MIRROR;/,
  'a set zone stores its mirror as an index within the set');
assert.doesNotMatch(slice(types, 'struct ZoneSetZone {', '};'), /String\s+(label|mirrorOf)/,
  'a set zone carries no label or mirrorOf string');
assert.match(types, /ZoneSetConfig zoneSets\[LW_MAX_ZONE_SETS\];/);
assert.match(slice(types, 'struct LookConfig {', '};'), /uint8_t zoneSet = 0;/);

// The swap happens in applyLookToRuntimeZones, after the client overrides are
// lifted and before the mirrors resolve; set looks skip look mirror overrides.
const applyLook = slice(main, 'void applyLookToRuntimeZones(const LookConfig& look) {', '\n}');
const removeOverrides = applyLook.indexOf('removeActiveClientPatternOverrides(runtimeConfig)');
const swap = applyLook.indexOf('swapRuntimeZoneSet(look)');
const resolveAt = applyLook.indexOf('resolveActiveZoneMirrors(runtimeConfig, &look)');
assert.ok(removeOverrides >= 0 && swap > removeOverrides && resolveAt > swap,
  'the zone-set swap sits between the override removal and resolveActiveZoneMirrors');
const swapBody = slice(main, 'static void swapRuntimeZoneSet(const LookConfig& look) {', '\n}');
assert.match(swapBody, /look\.mode == "sequence" \? activeZoneSet : look\.zoneSet/, 'recordings never change the arrangement');
assert.match(swapBody, /lwApplyZoneSet\(runtimeConfig\.zones, LW_MAX_ZONES, set\.zones, set\.zoneCount\)/);
assert.match(swapBody, /fill_solid\(leds, totalPixels, CRGB::Black\)/, 'a swap blanks the canvas');
assert.match(swapBody, /resetZoneAnimationClocks\(\)/, 'a swap restarts every zone clock');
assert.match(slice(main, 'void resolveActiveZoneMirrors(const RuntimeConfig& config, const LookConfig* look) {', '\n}\n'), /look->zoneSet == 0 && look->hasZoneLooks/,
  'a set look takes its mirrors from the set, not from look zones');
assert.match(slice(main, 'void applyRuntimeConfig(const RuntimeConfig& config) {', '\n}'),
  /activeZoneSet = 0;[\s\S]*resolveActiveZoneMirrors\(config, nullptr\)/, 'a new config starts on the base arrangement');

// Parse and strict validation.
assert.match(applyJson, /parseZoneSets\(doc, config, totalPixels\);/);
assert.ok(applyJson.indexOf('parseZoneSets(doc, config, totalPixels);') < applyJson.indexOf('look.zoneSet ='),
  'zone sets parse before looks so look.zoneSet can be bounded');
assert.match(storage, /look\.zoneSet = requestedSet > 0 && requestedSet <= config\.zoneSetCount/, 'an unknown set clamps to 0');
const strictSets = slice(storage, 'static bool validateZoneSetsStrict(', '\nvoid applyJsonToConfig(');
for (const text of [/zoneSets cannot be combined with kaleidoscopeMappings/, /zoneSets cannot be combined with provisional/,
  /zoneSets need zones for the base arrangement/, /duplicate zone id/, /lwFlatRangesErrorText\(rangeError\)/,
  /zoneMirrorErrorMessageFor\(set\.zones, set\.zoneCount, sources/, /cannot carry mirrorOf/, /is not in zoneSets\[/,
  /zoneSet must be a whole number from 0 to/]) {
  assert.match(strictSets, text);
}
const strictFull = slice(storage, 'bool validateRuntimeConfigJsonStrict(', '\nbool mountRuntimeSd(');
assert.match(strictFull, /validateZoneSetsStrict\(doc, totalPixels, message\)/);
assert.match(strictFull, /if \(\(value\["zoneSet"\] \| 0\) != 0\) found = true;/, 'set looks are not checked against zones[]');

// Frame readback: GET only, OPTIONS preflight, capped at 2048, binary, read-only.
assert.ok(web.includes('server.on("/api/frame", HTTP_OPTIONS, handleOptions);'), '/api/frame answers its preflight');
assert.ok(web.includes('server.on("/api/frame", HTTP_GET, handleFrameReadback);'));
assert.ok(!/server\.on\("\/api\/frame", HTTP_POST/.test(web), '/api/frame is read-only');
const frameHandler = slice(web, 'void handleFrameReadback() {', '\n}\n');
assert.match(frameHandler, /sendCors\(\);/);
assert.match(frameHandler, /count > LW_FRAME_READBACK_MAX_COUNT[\s\S]*server\.send\(400/, 'a count past the cap is a 400');
assert.match(frameHandler, /start \+ count > total[\s\S]*server\.send\(400/);
assert.match(frameHandler, /send_P\(200, "application\/octet-stream"/);
assert.doesNotMatch(frameHandler, /owner|capability/i, 'frame readback needs no owner session');
const frameWriter = slice(main, 'void runtimeWriteFrameReadback(', '\n}\n');
assert.match(frameWriter, /buffer\[0\] = 'L'; buffer\[1\] = 'W'; buffer\[2\] = 'F'; buffer\[3\] = '1';/);
assert.match(frameWriter, /leds\[start \+ i\]/, 'reads the logical canvas, before output colour processing');
assert.doesNotMatch(frameWriter, /outputColorPipeline|physicalLeds|FastLED\.getPixelData/, 'never reads the physical or colour-corrected buffer');

console.log('zone symmetry contract tests passed');
