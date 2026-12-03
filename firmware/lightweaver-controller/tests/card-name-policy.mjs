// Compiles and runs the card-name and Wi-Fi fallback policy headers on the host,
// then pins the contract the firmware routes and reports depend on.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import vm from 'node:vm';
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
// The card page relays a name write for Studio (bridge message `card-name`), on
// the same footing as config and owner-capability: the Studio opener only, never
// the limited client opener, and through the exact-write route so the card id
// and boot id are checked on the card itself.
for (const [name, text] of [['status', storage], ['firmware-info', main]]) {
  assert.match(text, /doc\["capabilities"\]\["cardNameBridge"\] = lightweaver::kCardNameBridgeVersion;/, `${name} advertises cardNameBridge`);
}
const bridgeSource = web.slice(web.indexOf('String studioBridgeScript()'), web.indexOf('return script;', web.indexOf('String studioBridgeScript()')));
let bridgeScript = '';
for (const token of bridgeSource.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|script \+= bridgeVersion;/g)) {
  if (token[0][0] === '"') bridgeScript += JSON.parse(token[0]);
  else if (token[0].startsWith('script')) bridgeScript += '9';
}
async function runBridge(studioOrigin, fetchReply) {
  const replies = [], fetched = [];
  const opener = { postMessage: message => replies.push(message) };
  let handler;
  vm.runInNewContext(bridgeScript, {
    location: { hash: `#studioBridge=1&studioOrigin=${encodeURIComponent(studioOrigin)}`, host: 'lightweaver.local', hostname: 'lightweaver.local' },
    window: { opener, addEventListener: (_, fn) => { handler = fn; } },
    URLSearchParams, URL, console, setTimeout, clearTimeout,
    get: async () => ({ ok: true }), post: async () => ({ ok: true }),
    fetch: async (url, init) => { fetched.push({ url, init }); return fetchReply(); },
  });
  const send = async payload => {
    await handler({ origin: studioOrigin, source: opener, data: { app: 'LightweaverStudioBridge', id: 7, type: 'card-name', payload } });
    return replies.at(-1);
  };
  return { send, fetched };
}
const goodName = { cardName: 'Hallway', expectedCardId: 'lw-b0fe81f61b44', expectedBootId: 'boot-1' };
const accepted = () => ({ ok: true, status: 200, json: async () => ({ ok: true, cardName: 'Hallway', cardId: 'lw-b0fe81f61b44', bootId: 'boot-1' }) });
const studio = await runBridge('https://led.mandalacodes.com', accepted);
const reply = await studio.send(goodName);
assert.equal(reply.ok, true);
assert.equal(reply.response.cardName, 'Hallway');
assert.equal(studio.fetched.length, 1);
assert.equal(studio.fetched[0].url, '/api/exact/v1/card-name', 'goes through the exact-write route');
assert.equal(studio.fetched[0].init.headers['X-Lightweaver-Card-Id'], 'lw-b0fe81f61b44');
assert.equal(studio.fetched[0].init.headers['X-Lightweaver-Boot-Id'], 'boot-1');
assert.deepEqual(JSON.parse(studio.fetched[0].init.body), { cardName: 'Hallway' }, 'only the name travels in the body');
// A write without the exact identity or a string name never reaches the card.
for (const bad of [{ ...goodName, expectedBootId: '' }, { ...goodName, expectedCardId: undefined }, { ...goodName, cardName: 7 }, {}]) {
  const before = studio.fetched.length;
  const refused = await studio.send(bad);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'invalid-payload');
  assert.equal(studio.fetched.length, before);
}
// The card's refusal (wrong card, restarted, invalid name) comes back with its reason.
const refusing = await runBridge('https://led.mandalacodes.com', () => ({ ok: false, status: 409, json: async () => ({ ok: false, reason: 'card-restarted' }) }));
const restarted = await refusing.send(goodName);
assert.equal(restarted.ok, false);
assert.equal(restarted.reason, 'card-restarted');
// The limited client opener (light.mandalacodes.com) never reaches it.
const client = await runBridge('https://light.mandalacodes.com', accepted);
const blocked = await client.send(goodName);
assert.equal(blocked.ok, false);
assert.equal(blocked.reason, 'forbidden');
assert.equal(client.fetched.length, 0, 'the client path must never reach the card name write');
const clientAllow = bridgeSource.match(/\['status','ping'[^\]]*\]/)?.[0] || '';
assert.ok(clientAllow, 'client allowlist found');
assert.doesNotMatch(clientAllow, /card-name/);
console.log('card name and Wi-Fi fallback policy tests passed');
