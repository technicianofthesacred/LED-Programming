import test from 'node:test';
import assert from 'node:assert/strict';
import { createLightsDirector, LIGHTS_LEVEL, lightsHeld } from './lightsDirector.js';
import { suspendLights } from './lightsHold.js';

// A clock and timers the test advances by hand.
function makeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setIntervalImpl: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms, at: time + ms, repeat: true }); return id; },
    setTimeoutImpl: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms, at: time + ms, repeat: false }); return id; },
    clearIntervalImpl: id => { timers.delete(id); },
    clearTimeoutImpl: id => { timers.delete(id); },
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        time = timer.at;
        if (timer.repeat) timer.at += timer.ms; else timers.delete(id);
        timer.fn();
        await settleMicrotasks();
      }
      time = end;
      await settleMicrotasks();
    },
  };
}
const settleMicrotasks = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

function setup(overrides = {}) {
  const clock = makeClock();
  const log = [];
  const sessions = [];
  const director = createLightsDirector({
    createSession: options => {
      const session = {
        options, pushed: [], state: 'idle',
        emit(next) { session.state = next.state; options.onStateChange?.({ error: null, restored: null, delivered: false, ...next }); },
        async start(frame) {
          log.push('create-start');
          session.emit({ state: 'starting' });
          if (overrides.failStart) { session.emit({ state: 'error', error: overrides.failStart }); throw overrides.failStart; }
          session.emit({ state: 'live', delivered: true });
          if (frame) session.pushed.push(frame);
        },
        push(frame) { if (session.state === 'live') session.pushed.push(frame); return true; },
        async stop(reason) {
          log.push(`stop:${reason}`);
          session.emit({ state: 'stopping' });
          session.emit({ state: 'restored', restored: true });
        },
        status: () => ({ state: session.state, delivered: true, restored: session.state === 'restored' ? true : null, error: null }),
      };
      log.push('create');
      sessions.push(session);
      return session;
    },
    ensurePermission: async host => { log.push(`permission:${host}`); },
    reclaim: async host => { log.push(`reclaim:${host}`); },
    ...clock,
    ...overrides.director,
  });
  return { director, clock, log, sessions };
}
const claimOf = (director, id, frame, extra = {}) => director.claim({
  id, getFrame: () => [frame], host: 'card.local', cardId: 'c1', projectId: 'p1', ...extra,
});

test('a single claim starts one session and pumps its frames', async () => {
  const { director, clock, log, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(sessions.length, 1);
  assert.equal(director.getState().state, 'live');
  assert.equal(director.getState().driver, 'arrange');
  await clock.advance(Math.round(1000 / 18) * 3);
  assert.ok(sessions[0].pushed.length >= 3);
  assert.deepEqual(sessions[0].pushed.at(-1), ['#111111']);
  assert.equal(log.filter(entry => entry === 'create-start').length, 1);
});

test('reclaim and permission run once per session start, before the session is made', async () => {
  const { director, log } = setup();
  claimOf(director, 'a', '#111111');
  claimOf(director, 'b', '#222222');
  await director.whenSettled();
  assert.deepEqual(log.slice(0, 4), ['reclaim:card.local', 'permission:card.local', 'create', 'create-start']);
  assert.equal(log.filter(entry => entry.startsWith('reclaim')).length, 1);
  assert.equal(log.filter(entry => entry.startsWith('permission')).length, 1);
});

test('a second claim of the same key takes over without a stop or a second start', async () => {
  const { director, clock, log, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  const before = sessions[0].pushed.length;
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(sessions.length, 1);
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
  assert.equal(director.getState().driver, 'wiring');
  assert.deepEqual(sessions[0].pushed[before], ['#222222']);
  await clock.advance(100);
  assert.deepEqual(sessions[0].pushed.at(-1), ['#222222']);
});

test('releasing the second hands back to the first with no stop or start', async () => {
  const { director, clock, log, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  const second = claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  second.release();
  await director.whenSettled();
  assert.equal(director.getState().driver, 'arrange');
  assert.deepEqual(sessions[0].pushed.at(-1), ['#111111']);
  await clock.advance(500);
  assert.equal(sessions.length, 1);
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
});

test('a test level claim beats a later screen claim, and the screen claim drives when it leaves', async () => {
  const { director, sessions } = setup();
  const test1 = claimOf(director, 'wiring', '#aaaaaa', { level: LIGHTS_LEVEL.test });
  await director.whenSettled();
  claimOf(director, 'arrange', '#bbbbbb');
  await director.whenSettled();
  assert.equal(director.getState().driver, 'wiring');
  assert.equal(test1.isDriving(), true);
  assert.deepEqual(director.statusFor('arrange'), { state: 'waiting', active: false });
  test1.release();
  assert.equal(director.getState().driver, 'arrange');
  assert.deepEqual(sessions[0].pushed.at(-1), ['#bbbbbb']);
});

test('the last release stops the session only after the grace', async () => {
  const { director, clock, log } = setup();
  const handle = claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  handle.release();
  await clock.advance(399);
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
  await clock.advance(2);
  await director.whenSettled();
  assert.deepEqual(log.filter(entry => entry.startsWith('stop')), ['stop:user']);
  assert.equal(director.getState().state, 'idle');
  assert.equal(director.getState().restored, true);
});

test('a claim inside the grace window reuses the session', async () => {
  const { director, clock, log, sessions } = setup();
  const handle = claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  handle.release();
  await clock.advance(200);
  claimOf(director, 'wiring', '#222222');
  await clock.advance(1000);
  await director.whenSettled();
  assert.equal(sessions.length, 1);
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
  assert.equal(director.getState().state, 'live');
});

test('a claim for a different card stops the old session, then starts a new one', async () => {
  const { director, log, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  claimOf(director, 'placed', '#333333', { cardId: 'c2' });
  await director.whenSettled();
  assert.equal(sessions.length, 2);
  const stop = log.indexOf('stop:user');
  const secondStart = log.lastIndexOf('create-start');
  assert.ok(stop > -1 && secondStart > stop);
  assert.equal(director.getState().state, 'live');
  assert.deepEqual(sessions[1].pushed[0], ['#333333']);
});

test('a superseded session stands down, does not restart itself, and takeBack restarts', async () => {
  const { director, clock, log, sessions } = setup();
  const handle = claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  sessions[0].emit({ state: 'superseded' });
  await director.whenSettled();
  await clock.advance(2000);
  assert.equal(director.getState().state, 'stood-down');
  assert.equal(sessions.length, 1);
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
  const status = director.statusFor('arrange');
  assert.equal(status.state, 'superseded');
  assert.match(status.error.message, /another studio window/i);
  await director.takeBack();
  assert.equal(sessions.length, 2);
  assert.equal(director.getState().state, 'live');
  handle.release();
});

test('a new claim after standing down starts again', async () => {
  const { director, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  sessions[0].emit({ state: 'superseded' });
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(sessions.length, 2);
  assert.equal(director.getState().state, 'live');
});

test('a start failure gives error, is reported by statusFor, and releasing clears it', async () => {
  const failure = new Error('card refused');
  const { director, clock, sessions } = setup({ failStart: failure });
  const handle = claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  await clock.advance(2000);
  assert.equal(director.getState().state, 'error');
  assert.equal(director.getState().error, failure);
  assert.equal(sessions.length, 1);
  const status = director.statusFor('arrange');
  assert.equal(status.state, 'error');
  assert.equal(status.error, failure);
  handle.release();
  assert.equal(director.getState().state, 'idle');
  assert.equal(director.getState().error, null);
});

test('getState and statusFor keep their reference while nothing changes', async () => {
  const { director, clock } = setup();
  claimOf(director, 'arrange', '#111111');
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  const state = director.getState();
  const driver = director.statusFor('wiring');
  const waiting = director.statusFor('arrange');
  await clock.advance(300);
  assert.equal(director.getState(), state);
  assert.equal(director.statusFor('wiring'), driver);
  assert.equal(director.statusFor('arrange'), waiting);
  assert.equal(director.statusFor('nobody'), null);
  assert.equal(driver.state, 'live');
  assert.equal(driver.delivered, true);
});

test('subscribers hear changes and can unsubscribe', async () => {
  const { director } = setup();
  let heard = 0;
  const off = director.subscribe(() => { heard += 1; });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.ok(heard > 0);
  off();
  const seen = heard;
  claimOf(director, 'wiring', '#222222');
  assert.equal(heard, seen);
});

test('prewarm fetches the permission once, and the session start does not repeat it', async () => {
  const { director, clock, log } = setup();
  await director.prewarm({ host: 'card.local' });
  await director.prewarm({ host: 'card.local' });
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 1);
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 1, 'a permission fetched under 30 s ago is reused');
  assert.ok(log.indexOf('create') > -1);
  // Past 30 s a new start asks again.
  await clock.advance(31_000);
  const second = setup();
  await second.director.prewarm({ host: 'a.local' });
  await second.clock.advance(31_000);
  claimOf(second.director, 'x', '#222222', { host: 'a.local' });
  await second.director.whenSettled();
  assert.equal(second.log.filter(entry => entry === 'permission:a.local').length, 2);
});

test('a prewarm that fails is swallowed and the start asks again', async () => {
  let asks = 0;
  const { director, log } = setup({ director: { ensurePermission: async () => { asks += 1; if (asks === 1) throw new Error('slow card'); } } });
  await director.prewarm({ host: 'card.local' });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(asks, 2);
  assert.equal(director.getState().state, 'live');
  assert.ok(log.includes('create'));
});

test('a prewarm in flight is shared by the session start', async () => {
  let release;
  let asks = 0;
  const { director } = setup({ director: { ensurePermission: () => { asks += 1; return new Promise(resolve => { release = resolve; }); } } });
  const warming = director.prewarm({ host: 'card.local' });
  claimOf(director, 'arrange', '#111111');
  await settleMicrotasks();
  release();
  await warming;
  await director.whenSettled();
  assert.equal(asks, 1);
  assert.equal(director.getState().state, 'live');
});

test('setLevel lets a claim win or lose without being made again', async () => {
  const { director, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  const wiring = claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(director.getState().driver, 'wiring', 'the later claim of the same level drives');
  const arrange = claimOf(director, 'arrange', '#111111', { level: 'test' });
  await director.whenSettled();
  assert.equal(director.getState().driver, 'arrange');
  arrange.setLevel('screen');
  assert.equal(director.getState().driver, 'arrange', 'same level again, and it is the newest claim');
  wiring.setLevel('test');
  assert.equal(director.getState().driver, 'wiring');
  assert.deepEqual(sessions[0].pushed.at(-1), ['#222222']);
  assert.equal(sessions.length, 1);
});

test('suspend stops the session, parks the claims, and only a new claim or takeBack brings the lights back', async () => {
  const { director, clock, log, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  await director.suspend('stop');
  assert.deepEqual(log.filter(entry => entry.startsWith('stop')), ['stop:user']);
  assert.equal(director.getState().state, 'idle');
  assert.equal(director.getState().driver, null);
  const parked = director.statusFor('arrange');
  assert.equal(parked.state, 'superseded');
  assert.equal(parked.active, false);
  await clock.advance(5000);
  await director.whenSettled();
  assert.equal(sessions.length, 1, 'nothing restarts by itself');
  await director.takeBack();
  assert.equal(sessions.length, 2);
  assert.equal(director.getState().state, 'live');
  assert.equal(director.statusFor('arrange').state, 'live');
  await director.suspend('stop');
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(sessions.length, 3);
  assert.equal(director.getState().driver, 'wiring');
});

test('lightsHeld is true while starting or live, and false once let go', async () => {
  const { director } = setup();
  assert.equal(lightsHeld(), false);
  const handle = claimOf(director, 'arrange', '#111111');
  assert.equal(lightsHeld(), true, 'starting counts');
  await director.whenSettled();
  assert.equal(lightsHeld(), true);
  await suspendLights('stop');
  assert.equal(lightsHeld(), false);
  assert.equal(director.getState().state, 'idle');
  handle.release();
});

function makeVisibility(initiallyHidden = false) {
  let hidden = initiallyHidden;
  const listeners = new Set();
  return {
    isHidden: () => hidden,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) { hidden = next; for (const listener of [...listeners]) listener(); },
  };
}

test('three minutes hidden lets go of the lights, and coming back does not restart them', async () => {
  const visibility = makeVisibility();
  const { director, clock, log, sessions } = setup({ director: { visibility } });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  visibility.set(true);
  await clock.advance(3 * 60_000 - 1000);
  assert.equal(director.getState().state, 'live');
  await clock.advance(2000);
  await director.whenSettled();
  assert.equal(director.getState().state, 'idle');
  assert.deepEqual(log.filter(entry => entry.startsWith('stop')), ['stop:user']);
  visibility.set(false);
  await clock.advance(5000);
  await director.whenSettled();
  assert.equal(sessions.length, 1);
  const status = director.statusFor('arrange');
  assert.equal(status.state, 'superseded');
  assert.equal(status.error.message, 'Studio let go of the lights while this window was hidden');
  await director.takeBack();
  assert.equal(director.getState().state, 'live');
});

test('a window that comes back inside the three minutes keeps the lights', async () => {
  const visibility = makeVisibility();
  const { director, clock, log } = setup({ director: { visibility } });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  visibility.set(true);
  await clock.advance(2 * 60_000);
  visibility.set(false);
  await clock.advance(5 * 60_000);
  await director.whenSettled();
  assert.equal(director.getState().state, 'live');
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
});

test('a window hidden with no lights on does nothing when the time passes', async () => {
  const visibility = makeVisibility(true);
  const { director, clock, log } = setup({ director: { visibility } });
  await clock.advance(10 * 60_000);
  assert.equal(director.getState().state, 'idle');
  assert.equal(log.length, 0);
});

test('lights that start while the window is hidden are let go after the same wait', async () => {
  const visibility = makeVisibility(true);
  const { director, clock } = setup({ director: { visibility } });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(director.getState().state, 'live');
  await clock.advance(3 * 60_000 + 10);
  await director.whenSettled();
  assert.equal(director.getState().state, 'idle');
});
