// Compiles and runs the card-name and Wi-Fi fallback policy headers on the host,
// then pins the contract the firmware routes and reports depend on.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'lw-card-name-'));
try {
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', join(root, 'tests/card-name-policy.cpp'), '-o', join(dir, 'policy')]);
  execFileSync(join(dir, 'policy'));
} finally { rmSync(dir, { recursive: true, force: true }); }

const read = name => readFileSync(join(root, name), 'utf8');
const web = read('src/LightweaverWeb.cpp');
const storage = read('src/LightweaverStorage.cpp');
const main = read('src/main.cpp');

// The card name has its own route, registered with its preflight, so the exact
// write guard (card id and boot id) can reach it through /api/exact/v1/.
assert.match(web, /server\.on\("\/api\/card-name", HTTP_OPTIONS, handleOptions\);/);
assert.match(web, /server\.on\("\/api\/card-name", HTTP_POST, handleCardNamePost\);/);
const handler = web.slice(web.indexOf('void handleCardNamePost()'), web.indexOf('// Clear the saved project WITHOUT touching WiFi')).replace(/\/\/.*$/gm, '');
assert.match(handler, /sendCors\(\)/, 'same exact-origin CORS as every other write');
assert.match(handler, /runtimeSetCardName\(/);
assert.doesNotMatch(handler, /OwnerCapability|owner-session|Capability|button|touch/i,
  'no touch or capability is required (THINKING 2026-11-23)');
// Both identity payloads and the capability list report it.
for (const [name, text] of [['status', storage], ['firmware-info', main]]) {
  assert.match(text, /doc\["cardName"\] = runtimeCardName\(\);/, `${name} reports cardName`);
  assert.match(text, /doc\["capabilities"\]\["cardName"\] = lightweaver::kCardNameVersion;/, `${name} advertises the cardName capability`);
}
// A project clear and a Wi-Fi reset leave the name alone; only prefs.clear() (factory reset) removes it.
const resetWifi = main.slice(main.indexOf('void runtimeResetWifi()'), main.indexOf('bool runtimeClearProject('));
assert.doesNotMatch(resetWifi, /cardName/);
assert.match(resetWifi, /prefs\.remove\("wifiPrev"\)/, 'a Wi-Fi reset must not let a kept network come back');
console.log('card name and Wi-Fi fallback policy tests passed');
