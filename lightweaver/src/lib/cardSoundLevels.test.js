import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SOUND_LEVELS_BRIDGE_HZ,
  SOUND_LEVELS_HTTP_HZ,
  cardHearsSound,
  cardLevelsSender,
  createSoundLevelsPump,
  levelsFromBands,
} from './cardSoundLevels.js';

function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {
    setInterval: (fn, ms) => { timers.set(next, { fn, ms }); return next++; },
    clearInterval: id => timers.delete(id),
    tick: () => [...timers.values()].forEach(timer => timer.fn()),
    timers,
  };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('bands become whole bytes 0..255 and bad values become 0', () => {
  assert.deepEqual(levelsFromBands({ bass: 1, mid: 0.5, hi: 0 }), [255, 128, 0]);
  assert.deepEqual(levelsFromBands({ bass: 2, mid: -1, hi: NaN }), [255, 0, 0]);
  assert.deepEqual(levelsFromBands(undefined), [0, 0, 0]);
  assert.equal(cardHearsSound({ soundLevels: 1 }), true);
  assert.equal(cardHearsSound({}), false);
  assert.equal(cardHearsSound(null), false);
});

test('the pump runs at 30 Hz over the bridge and 10 Hz over HTTP, newest levels only', async () => {
  const timers = fakeTimers();
  const sent = [];
  const bridge = createSoundLevelsPump({ transport: 'bridge', send: async levels => { sent.push(levels); }, ...timers });
  assert.equal(bridge.intervalMs, Math.round(1000 / SOUND_LEVELS_BRIDGE_HZ));
  assert.equal(createSoundLevelsPump({ transport: 'http', send: async () => {}, ...timers }).intervalMs, 1000 / SOUND_LEVELS_HTTP_HZ);
  bridge.start();
  bridge.start();
  assert.equal(timers.timers.size, 1, 'start is idempotent');
  bridge.push({ bass: 0.1, mid: 0, hi: 0 });
  bridge.push({ bass: 1, mid: 1, hi: 1 });
  timers.tick();
  await flush();
  assert.deepEqual(sent, [[255, 255, 255]], 'latest wins, the older push is never sent');
});

test('a send in flight is never overtaken; the next tick sends what is newest', async () => {
  const timers = fakeTimers();
  const sent = [];
  let release;
  const pump = createSoundLevelsPump({ send: levels => { sent.push(levels); return new Promise(resolve => { release = resolve; }); }, ...timers });
  pump.start();
  pump.push({ bass: 0.2, mid: 0, hi: 0 });
  timers.tick(); await flush();
  pump.push({ bass: 0.9, mid: 0, hi: 0 });
  timers.tick(); timers.tick(); await flush();
  assert.equal(sent.length, 1, 'no second send while the first is unanswered');
  release(); await flush();
  timers.tick(); await flush();
  assert.deepEqual(sent.map(levels => levels[0]), [51, 230]);
});

test('stop clears the timer, sends one zero packet and later pushes send nothing', async () => {
  const timers = fakeTimers();
  const sent = [];
  const pump = createSoundLevelsPump({ send: async levels => { sent.push(levels); }, ...timers });
  pump.start();
  assert.equal(pump.running, true);
  pump.push({ bass: 1, mid: 1, hi: 1 });
  pump.stop();
  await flush();
  assert.equal(pump.running, false);
  assert.equal(timers.timers.size, 0);
  assert.deepEqual(sent, [[0, 0, 0]]);
  pump.push({ bass: 1, mid: 1, hi: 1 });
  timers.tick(); await flush();
  assert.equal(sent.length, 1);
  pump.stop();
  await flush();
  assert.equal(sent.length, 1, 'stopping twice sends nothing more');
});

test('a failing send reports once per run and the pump keeps going', async () => {
  const timers = fakeTimers();
  const errors = [];
  let calls = 0;
  const pump = createSoundLevelsPump({ send: async () => { calls += 1; throw new Error('card quiet'); }, onError: error => errors.push(error.message), ...timers });
  pump.start();
  for (let i = 0; i < 3; i += 1) { timers.tick(); await flush(); }
  assert.equal(calls, 3);
  assert.deepEqual(errors, ['card quiet']);
});

test('senders use the card page message "levels" on the bridge and POST {"l":[...]} directly', async () => {
  const calls = [];
  const bridge = cardLevelsSender({ transport: 'bridge', host: 'lightweaver.local', sendBridge: async (...args) => { calls.push(args); } });
  await bridge([1, 2, 3]);
  assert.deepEqual(calls[0], ['levels', { levels: [1, 2, 3] }, { host: 'lightweaver.local', timeoutMs: 1500 }]);
  const direct = [];
  await cardLevelsSender({ transport: 'http', host: 'x', request: async (...args) => { direct.push(args); } })([4, 5, 6]);
  assert.deepEqual(direct[0], ['/api/sound/levels', { method: 'POST', body: { l: [4, 5, 6] } }]);
});
