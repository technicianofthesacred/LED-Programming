import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../src');
const types = readFileSync(resolve(srcDir, 'LightweaverTypes.h'), 'utf8');
const storage = readFileSync(resolve(srcDir, 'LightweaverStorage.cpp'), 'utf8');
const main = readFileSync(resolve(srcDir, 'main.cpp'), 'utf8');
const web = readFileSync(resolve(srcDir, 'LightweaverWeb.cpp'), 'utf8');

assert.match(types, /struct\s+LookZoneConfig\s*\{/);
assert.match(types, /LookZoneConfig\s+zones\[LW_MAX_ZONES\]/);
assert.match(types, /bool\s+hasZoneLooks\s*=\s*false/);

assert.match(storage, /void\s+resetLookZone\(/);
assert.match(storage, /lookJson\["zones"\]\.as<JsonArray>\(\)/);
assert.match(storage, /look\.hasZoneLooks\s*=\s*look\.zoneCount\s*>\s*0/);

assert.match(main, /void\s+applyLookToRuntimeZones\(const LookConfig& look\)/);
assert.match(main, /applyLookToRuntimeZones\(look\);/);
assert.match(
  main,
  /if\s*\(!look\s*\)\s*\{[\s\S]*renderProceduralPattern\(zone\.patternId/,
  'renderZone should render compiled procedural patterns even when the selected playlist only contains combo looks',
);

assert.match(main, /bool\s+isLoadedLookRenderable\(const LookConfig& look, bool zoneTargeted\)/);
const resolverStart = main.indexOf('bool isLoadedLookRenderable(const LookConfig& look, bool zoneTargeted) {');
const resolverEnd = main.indexOf('\n}', resolverStart);
const resolver = main.slice(resolverStart, resolverEnd);
assert.match(resolver, /look\.mode\s*==\s*"combo"/, 'combo must be an explicit supported loaded-look mode');
assert.match(resolver, /if\s*\(zoneTargeted\)\s*return false;/, 'zone-targeted combo requests must reject');
assert.match(resolver, /isSupportedCompiledPattern\(look\.zones\[i\]\.patternId\)/, 'every combo zone must resolve to a compiled renderer');
assert.match(resolver, /look\.mode\s*==\s*"procedural"/);
assert.match(resolver, /isSupportedProceduralPattern\(look\.preset\)/, 'procedural looks require a procedural preset');
assert.match(resolver, /look\.mode\s*==\s*"preset"/);
assert.match(resolver, /isSupportedPresetPattern\(look\.preset\)/, 'preset looks require a preset renderer');
assert.match(resolver, /look\.mode\s*==\s*"sequence"/);
assert.match(resolver, /look\.file\.length\(\)\s*>\s*0[\s\S]*look\.sequenceBytes\s*>\s*0[\s\S]*look\.sequenceSha256\.length\(\)\s*==\s*64/,
  'sequence looks must have a structurally usable asset declaration before selection');
assert.match(main, /bool\s+prepareLookForSelection\([\s\S]*prepareSequence\(look, prepared\)/,
  'sequence selection must open and verify the actual playback file before mutating visible state');
assert.match(resolver, /return false;/, 'unsupported loaded-look modes must reject');
assert.match(main, /uint64_t\s+requiredBytes\s*=\s*uint64_t\(LWSEQ_HEADER_BYTES\)\s*\+\s*uint64_t\(frameCount\)\s*\*\s*frameBytes/);
assert.match(main, /requiredBytes\s*>\s*file\.size\(\)/, 'sequence preflight must prove all declared frames exist, not only the header');

assert.match(main, /bool\s+selectLookInstant\(int index\)/, 'instant loaded-look selection must report apply success');
assert.match(web, /void\s+handlePatterns\(\)[\s\S]*writeNativeRecipeJson\(p\["nativeRecipe"\]/,
  'installed-pattern readback must include native recipes instead of dropping their phase derivative');
assert.match(web, /handlePatterns\(\)[\s\S]*forEachReversedSegment\(cfg,[\s\S]*reverseColorJourneyPhaseSpan\(readback, start, count\)/,
  'legacy v1 readback must undo the logical-frame reversal before returning physical phase order');
assert.match(main, /return\s+selectLookInstant\(/, 'global acknowledgement must derive from loaded-look apply success');
const instantStart = main.indexOf('bool selectLookInstant(int index) {');
const instantEnd = main.indexOf('\n}', instantStart);
const instantSelect = main.slice(instantStart, instantEnd);
assert.doesNotMatch(instantSelect, /nextIndex\s*==\s*currentLookIndex[\s\S]*return true/, 'reselecting the current look must reapply and render changed zone state');
assert.match(instantSelect, /applyPreparedLookInstant\(nextIndex, &prepared\)/,
  'current-look reselection must commit the real prepared-file apply path');

assert.match(main, /const LookConfig\*\s+findLookByExactId\(/);
assert.match(main, /const LookConfig\*\s+findLookByPresetAlias\(/);
const targetPreflightStart = main.indexOf('bool runtimeCanSelectPatternByIdZ(');
const targetSelectStart = main.indexOf('bool runtimeSelectPatternByIdZ(', targetPreflightStart);
const targetPreflight = main.slice(targetPreflightStart, targetSelectStart);
assert.ok(
  targetPreflight.indexOf('isSupportedCompiledPattern(patternId)') < targetPreflight.indexOf('findLookByExactId(patternId)'),
  'zone-targeted compiled renderer ids must win before any loaded-look alias resolution',
);
assert.match(
  targetPreflight,
  /!look\s*&&\s*!isSupportedCompiledPattern\(patternId\)\s*&&\s*!zoneTargeted[\s\S]*findLookByPresetAlias\(patternId\)/,
  'global preset aliases must not shadow an exact compiled renderer id during preflight',
);
const renderZoneStart = main.indexOf('bool renderZone(');
const renderZoneEnd = main.indexOf('\n}', renderZoneStart);
const renderZone = main.slice(renderZoneStart, renderZoneEnd);
assert.match(renderZone, /isSupportedCompiledPattern\(zone\.patternId\)\s*\?\s*nullptr/, 'compiled zone ids must bypass loaded look aliases during rendering');
const globalSelectStart = main.indexOf('bool runtimeSelectPatternById(const String& id) {');
const globalSelectEnd = main.indexOf('\n}', globalSelectStart);
const globalSelect = main.slice(globalSelectStart, globalSelectEnd);
assert.ok(
  globalSelect.indexOf('isSupportedCompiledPattern(id)') < globalSelect.indexOf('findLookByPresetAlias(id)'),
  'global compiled renderer ids must win before loaded-look preset aliases',
);
const startLookStart = main.indexOf('bool startLook(uint8_t index, PreparedSequence* prepared) {');
const startLookEnd = main.indexOf('\n}', startLookStart);
const startLook = main.slice(startLookStart, startLookEnd);
assert.ok(
  startLook.indexOf('openSequence(look, prepared)') < startLook.indexOf('applyLookToRuntimeZones(look)'),
  'sequence open must succeed before any runtime-zone mutation',
);

console.log('playlist-combo-looks tests passed');
