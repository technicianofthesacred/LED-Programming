// The card's own microphone (capability cardMic). The band maths and the
// Studio-wins source rule run on a host (mic-bands.cpp); the I2S wiring, the
// start-up guard and the status fields are pinned by source.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';

const here = import.meta.dirname;
const root = resolve(here, '..');
const read = (name) => readFileSync(resolve(root, name), 'utf8');

const temp = mkdtempSync(resolve(os.tmpdir(), 'lw-mic-bands-'));
try {
  const binary = resolve(temp, 'mic-bands');
  execFileSync('c++', [
    '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-I', resolve(root, 'src'),
    resolve(root, 'src/LightweaverShapePatterns.cpp'),
    resolve(here, 'mic-bands.cpp'),
    '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}

const micHeader = read('src/LightweaverMic.h');
assert.match(micHeader, /LW_MIC_SCK_PIN = 39;/);
assert.match(micHeader, /LW_MIC_WS_PIN = 40;/);
assert.match(micHeader, /LW_MIC_SD_PIN = 42;/);

const mic = read('src/LightweaverMic.cpp');
assert.match(mic, /pinTaken\(config, LW_MIC_SCK_PIN\) \|\| pinTaken\(config, LW_MIC_WS_PIN\) \|\| pinTaken\(config, LW_MIC_SD_PIN\)/,
  'the mic never takes a pin an LED output or control uses');
assert.match(mic, /I2S_CHANNEL_FMT_RIGHT_LEFT/, 'both slots are read, so either L\/R wiring works');
assert.match(mic, /i2s_driver_uninstall\(kMicPort\);\s*micRun = MicRun::Stopped;/, 'an absent mic hands its pins back');
assert.match(mic, /xTaskCreatePinnedToCore\(micLoop, "lw-mic", kMicTaskStack, nullptr, 2, &micTask, 0\)/);

const main = read('src/main.cpp');
const normalPlay = main.indexOf('setupWledRealtime(leds, totalPixels);');
const begin = main.indexOf('lightweaverMicBegin(runtimeConfig);');
const beacon = main.indexOf('setupFactoryBeaconOutputs()) {');
assert.ok(normalPlay > 0 && begin > normalPlay && beacon < normalPlay,
  'the mic starts only on the normal-play branch, never under the blank-card beacon or safe discovery');
assert.equal(main.split('lightweaverMicBegin(').length - 1, 1, 'one start-up call');
assert.match(main, /lightweaverMicPoll\(now\);\s*lightweaver::soundLevels\(\)\.tick\(now\);/, 'the render tick polls the mic first');
assert.match(main, /doc\["capabilities"\]\["cardMic"\] = LW_CARD_MIC_VERSION;/);

const storage = read('src/LightweaverStorage.cpp');
assert.match(storage, /doc\["capabilities"\]\["cardMic"\] = LW_CARD_MIC_VERSION;/);
assert.match(storage, /doc\["mic"\] = lightweaverMicStatusName\(\);/);
assert.match(storage, /doc\["soundSource"\] = lightweaver::soundLevels\(\)\.sourceName\(millis\(\)\);/);

console.log('mic-bands tests passed');
