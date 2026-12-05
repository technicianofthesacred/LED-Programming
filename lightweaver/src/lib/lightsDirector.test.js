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
          session.emit({ state: 'live', delivered: overrides.undelivered !== true });
          if (frame) session.pushed.push(frame);
        },
        push(frame) { if (session.state === 'live') session.pushed.push(frame); return true; },
        async stop(reason) {
          log.push(`stop:${reason}`);
          session.emit({ state: 'stopping' });
          if (overrides.failStop) { session.emit({ state: 'error', error: overrides.failStop }); throw overrides.failStop; }
          session.emit({ state: 'restored', restored: true });
        },
        status: () => ({ state: session.state, delivered: overrides.undelivered !== true, restored: session.state === 'restored' ? true : null, error: null }),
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
  sessions[0].emit({ state: 'superseded', otherWindow: true });
  await director.whenSettled();
  await clock.advance(2000);
  assert.equal(director.getState().state, 'stood-down');
  assert.equal(sessions.length, 1);
  assert.equal(log.filter(entry => entry.startsWith('stop')).length, 0);
  const status = director.statusFor('arrange');
  assert.equal(status.state, 'superseded');
  assert.match(status.error.message, /another studio window/i);
  assert.equal(status.otherWindow, true);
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

test('a start failure while the lights are wanted reconnects by itself, and releasing clears it', async () => {
  const failure = new Error('card refused');
  const { director, clock, sessions } = setup({ failStart: failure });
  const handle = claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(director.getState().state, 'reconnecting');
  assert.equal(director.getState().error, failure);
  assert.equal(sessions.length, 1);
  const status = director.statusFor('arrange');
  assert.deepEqual({ ...status, error: null }, { state: 'reconnecting', active: false, delivered: false, error: null, restored: null, stalledMs: 0 });
  assert.equal(status.error, failure);
  await clock.advance(1000);
  assert.equal(sessions.length, 2, 'first retry after 1 s');
  assert.equal(director.getState().state, 'reconnecting');
  handle.release();
  assert.equal(director.getState().state, 'idle');
  assert.equal(director.getState().error, null);
  await clock.advance(10_000);
  assert.equal(sessions.length, 2, 'nothing retries once the claim is gone');
});

test('retries wait 1 s, then 2 s, then every 4 s', async () => {
  const { director, clock, sessions } = setup({ failStart: new Error('down') });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(sessions.length, 1);
  await clock.advance(999);
  assert.equal(sessions.length, 1);
  await clock.advance(1);
  assert.equal(sessions.length, 2);
  await clock.advance(1999);
  assert.equal(sessions.length, 2);
  await clock.advance(1);
  assert.equal(sessions.length, 3);
  await clock.advance(3999);
  assert.equal(sessions.length, 3);
  await clock.advance(1);
  assert.equal(sessions.length, 4);
  await clock.advance(4000);
  assert.equal(sessions.length, 5);
  await clock.advance(4000);
  assert.equal(sessions.length, 6);
});

test('a session that dies after it was live reconnects, and the first delivered frame returns it to live', async () => {
  const { director, clock, sessions, log } = setup();
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(director.getState().state, 'live');
  sessions[0].emit({ state: 'error', error: new Error('The card did not take the live frames') });
  await director.whenSettled();
  assert.equal(director.getState().state, 'reconnecting');
  assert.equal(director.statusFor('wiring').state, 'reconnecting');
  assert.equal(director.statusFor('wiring').active, false);
  await clock.advance(1000);
  assert.equal(sessions.length, 2);
  // The new session started, but nothing is delivered until it says so.
  assert.ok(log.includes('create-start'));
  assert.equal(director.getState().state, 'live', 'the test session reports delivered at once');
  assert.equal(director.statusFor('wiring').state, 'live');
});

test('a retry that has started but not delivered still reads reconnecting, then live on the first delivered frame', async () => {
  const { director, clock, sessions } = setup({ undelivered: true });
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  sessions[0].emit({ state: 'live', delivered: true });
  sessions[0].emit({ state: 'error', error: new Error('gone') });
  await director.whenSettled();
  await clock.advance(1000);
  assert.equal(sessions.length, 2);
  assert.equal(director.getState().state, 'reconnecting');
  assert.equal(director.statusFor('wiring').state, 'reconnecting');
  sessions[1].emit({ state: 'live', delivered: true });
  assert.equal(director.getState().state, 'live');
  assert.equal(director.getState().delivered, true);
  assert.equal(director.getState().error, null);
  assert.equal(director.statusFor('wiring').state, 'live');
  // The count starts over: the next loss waits 1 s again.
  sessions[1].emit({ state: 'error', error: new Error('gone again') });
  await clock.advance(1000);
  assert.equal(sessions.length, 3);
});

test('frames keep being pushed to a retry session so it can deliver', async () => {
  const { director, clock, sessions } = setup({ undelivered: true });
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  sessions[0].emit({ state: 'live', delivered: true });
  sessions[0].emit({ state: 'error', error: new Error('gone') });
  await clock.advance(1000);
  const before = sessions[1].pushed.length;
  await clock.advance(500);
  assert.ok(sessions[1].pushed.length > before);
});

test('a new claim while reconnecting retries at once', async () => {
  const { director, clock, sessions } = setup({ failStart: new Error('down') });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(sessions.length, 1);
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(sessions.length, 2, 'no wait for the timer');
  assert.equal(director.getState().state, 'reconnecting');
  await clock.advance(0);
});

test('takeBack while reconnecting retries at once', async () => {
  const { director, sessions } = setup({ failStart: new Error('down') });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  await director.takeBack();
  assert.equal(sessions.length, 2);
});

test('every retry fetches a fresh owner permission', async () => {
  const { director, clock, log } = setup({ failStart: new Error('down') });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 1);
  await clock.advance(1000);
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 2, 'well inside the 30 s the cache would reuse');
  await clock.advance(2000);
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 3);
});

test('a session that ends in error drops the cached permission', async () => {
  const { director, sessions, log } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 1);
  sessions[0].emit({ state: 'error', error: new Error('gone') });
  await director.whenSettled();
  const handle = claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(log.filter(entry => entry === 'permission:card.local').length, 2);
  handle.release();
});

test('a stood-down director never retries by itself', async () => {
  const { director, clock, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  sessions[0].emit({ state: 'superseded' });
  await clock.advance(20_000);
  assert.equal(director.getState().state, 'stood-down');
  assert.equal(sessions.length, 1);
});

test('a suspended director never retries by itself, and a new claim starts again', async () => {
  const { director, clock, sessions } = setup({ failStart: new Error('down') });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(director.getState().state, 'reconnecting');
  await director.suspend('hidden');
  await clock.advance(20_000);
  assert.equal(sessions.length, 1);
  assert.equal(director.getState().state, 'idle');
  assert.equal(director.statusFor('arrange').state, 'superseded');
});

test('a reconnecting director counts as holding the lights', async () => {
  const { director } = setup({ failStart: new Error('down') });
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  assert.equal(lightsHeld(), true);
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

test('a released claim reports stopping until the lights are let go, then restored, until it claims again', async () => {
  const { director, clock } = setup();
  const claim = claimOf(director, 'placed', '#111111');
  await director.whenSettled();
  assert.equal(director.statusFor('placed').state, 'live');
  claim.release();
  assert.equal(director.statusFor('placed').state, 'stopping');
  await clock.advance(450);
  await director.whenSettled();
  const ended = director.statusFor('placed');
  assert.equal(ended.state, 'restored');
  assert.equal(ended.restored, true);
  assert.equal(ended.released, true);
  claimOf(director, 'placed', '#111111');
  assert.equal(director.statusFor('placed').released, undefined, 'a new run never inherits the last ending');
  director.forget('placed');
});

test('a released claim whose session another claim keeps alive says handed-over, never restored', async () => {
  const { director, clock } = setup();
  const first = claimOf(director, 'placed', '#111111');
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  first.release();
  await clock.advance(450);
  await director.whenSettled();
  assert.deepEqual(
    { state: director.statusFor('placed').state, restored: director.statusFor('placed').restored },
    { state: 'handed-over', restored: false },
  );
});

test('a release the card refused ends in error, not restored', async () => {
  const boom = new Error('card said no');
  const { director, clock } = setup({ failStop: boom });
  const claim = claimOf(director, 'placed', '#111111');
  await director.whenSettled();
  claim.release();
  await clock.advance(450);
  await director.whenSettled();
  const ended = director.statusFor('placed');
  assert.equal(ended.state, 'error');
  assert.equal(ended.error, boom);
  assert.equal(ended.restored, false);
});

test('a live session that stops taking frames shows delivered false with stalledMs, and the next delivered frame clears it', async () => {
  const { director, sessions } = setup();
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  assert.equal(director.statusFor('wiring').delivered, true);
  assert.equal(director.statusFor('wiring').stalledMs, 0);
  sessions[0].emit({ state: 'live', delivered: false, stalledMs: 1800 });
  const status = director.statusFor('wiring');
  assert.equal(status.state, 'live');
  assert.equal(status.delivered, false);
  assert.equal(status.stalledMs, 1800);
  assert.equal(director.getState().stalledMs, 1800);
  sessions[0].emit({ state: 'live', delivered: false, stalledMs: 2400 });
  assert.equal(director.statusFor('wiring').stalledMs, 2400, 'the figure follows the session');
  sessions[0].emit({ state: 'live', delivered: true, stalledMs: 0 });
  assert.equal(director.statusFor('wiring').delivered, true);
  assert.equal(director.statusFor('wiring').stalledMs, 0);
});

test('a status object is reused while nothing about the stall changes', async () => {
  const { director, sessions } = setup();
  claimOf(director, 'wiring', '#222222');
  await director.whenSettled();
  sessions[0].emit({ state: 'live', delivered: false, stalledMs: 1800 });
  const first = director.statusFor('wiring');
  assert.equal(director.statusFor('wiring'), first);
});

test('a stream taken by a screen of this window is not another window, and reads differently', async () => {
  const { director, sessions } = setup();
  claimOf(director, 'arrange', '#111111');
  await director.whenSettled();
  sessions[0].emit({ state: 'superseded', otherWindow: false });
  const status = director.statusFor('arrange');
  assert.equal(status.state, 'superseded');
  assert.equal('otherWindow' in status, false);
  assert.match(status.error.message, /another screen/i);
  assert.equal(director.getState().otherWindow, false);
});

test('a claim for a screen that is not in front does not drive, and lightsHeld says so', async () => {
  const { director, sessions } = setup();
  director.setFrontScreen('layout');
  claimOf(director, 'layout-test', '#111111', { screen: 'layout' });
  await director.whenSettled();
  assert.equal(director.getState().driver, 'layout-test');
  assert.equal(lightsHeld(), true);
  director.setFrontScreen('pattern');
  assert.equal(lightsHeld(), false, 'false at once, before the session has even stopped');
  assert.equal(director.getState().driver, null);
  assert.equal(director.statusFor('layout-test').state, 'waiting');
  await director.whenSettled();
  assert.equal(director.getState().state, 'idle');
  assert.equal(sessions.length, 1);
  assert.equal(lightsHeld(), false);
});

test('a parked claim resumes by itself when its screen is in front again', async () => {
  const { director, sessions, log } = setup();
  director.setFrontScreen('layout');
  claimOf(director, 'layout-test', '#111111', { screen: 'layout' });
  await director.whenSettled();
  director.setFrontScreen('pattern');
  await director.whenSettled();
  assert.ok(log.includes('stop:user'));
  director.setFrontScreen('layout');
  await director.whenSettled();
  assert.equal(sessions.length, 2, 'a fresh session starts');
  assert.equal(director.getState().state, 'live');
  assert.equal(director.getState().driver, 'layout-test');
  assert.equal(lightsHeld(), true);
});

test('only claims of the front screen compete, and a claim naming several screens drives on any of them', async () => {
  const { director } = setup();
  claimOf(director, 'layout-arrange', '#111111', { screen: 'layout' });
  claimOf(director, 'lab', '#222222', { screen: ['pattern-lab', 'show'], level: 'test' });
  await director.whenSettled();
  director.setFrontScreen('layout');
  assert.equal(director.getState().driver, 'layout-arrange', 'the test level claim sits out while its screens are behind');
  director.setFrontScreen('show');
  assert.equal(director.getState().driver, 'lab');
  director.setFrontScreen(null);
  assert.equal(director.getState().driver, 'lab', 'with no front screen named everything may drive, best claim first');
});

test('a claim that names no screen drives whatever is in front', async () => {
  const { director } = setup();
  director.setFrontScreen('pattern');
  claimOf(director, 'anywhere', '#111111');
  await director.whenSettled();
  assert.equal(director.getState().state, 'live');
  assert.equal(lightsHeld(), true);
});

test('a claim made for a screen that is behind never opens a session', async () => {
  const { director, sessions } = setup();
  director.setFrontScreen('pattern');
  claimOf(director, 'layout-test', '#111111', { screen: 'layout' });
  await director.whenSettled();
  assert.equal(sessions.length, 0);
  assert.equal(director.getState().state, 'idle');
  assert.equal(lightsHeld(), false);
});

test('a reconnecting claim does not retry while its screen is behind, and retries at once when it returns', async () => {
  const { director, clock, sessions } = setup({ failStart: new Error('down') });
  director.setFrontScreen('layout');
  claimOf(director, 'layout-test', '#111111', { screen: 'layout' });
  await director.whenSettled();
  assert.equal(director.getState().state, 'reconnecting');
  director.setFrontScreen('pattern');
  await clock.advance(20_000);
  assert.equal(sessions.length, 1);
  director.setFrontScreen('layout');
  await director.whenSettled();
  assert.equal(sessions.length, 2, 'back in front, the retry does not wait for its timer');
});
