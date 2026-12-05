import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeanLightsSession } from './lightsDirectorSession.js';

// A frame stream the test drives by hand.
function fakeStream(options, extras = {}) {
  const stream = {
    options, pushed: [], started: false, stops: [], stats: { consecutiveFailures: 0, failingForMs: 0, lastError: null },
    start() { stream.started = true; return true; },
    push(frame) { stream.pushed.push(frame); return true; },
    async stop(args) {
      stream.stops.push(args || null);
      if (extras.failRelease) stream.stats = { ...stream.stats, lastError: extras.failRelease };
    },
    getStats: () => stream.stats,
  };
  return stream;
}

function setup(extras = {}) {
  const calls = [];
  const states = [];
  const streams = [];
  const session = createLeanLightsSession({
    host: 'card.local', fps: 18, authority: { transport: 'local-origin' },
    validateCurrent: () => true,
    onStateChange: next => states.push(next),
    createStream: options => { calls.push('createStream'); const s = fakeStream(options, extras); streams.push(s); return s; },
    getColorProfile: () => null,
    failureGraceMs: 5000,
  });
  return { session, calls, states, streams };
}

test('start makes the stream, goes live and sends the first frame, with nothing read first', async () => {
  const { session, calls, streams } = setup();
  await session.start(['#111111']);
  assert.deepEqual(calls, ['createStream']);
  assert.equal(streams[0].started, true);
  assert.deepEqual(streams[0].pushed, [['#111111']]);
  assert.equal(session.status().state, 'live');
  assert.equal(streams[0].options.host, 'card.local');
  assert.deepEqual(streams[0].options.authority, { transport: 'local-origin' });
  assert.equal(typeof streams[0].options.canSendFrame, 'function');
  assert.equal(typeof streams[0].options.onHealth, 'function');
});

test('a card that already reports streaming is not refused (nothing is read)', async () => {
  const { session } = setup();
  await assert.doesNotReject(() => session.start(['#111111']));
});

test('a delivered report sets delivered', async () => {
  const { session, streams } = setup();
  await session.start(['#111111']);
  assert.equal(session.status().delivered, false);
  streams[0].options.onHealth({ delivered: true });
  assert.equal(session.status().delivered, true);
});

test('another window taking the stream reports superseded and sends no cancel', async () => {
  const { session, states, streams } = setup();
  await session.start(['#111111']);
  streams[0].options.onHealth({ delivered: false, reason: 'stream-superseded', consecutiveFailures: 1, failingForMs: 0 });
  await session.stop('user').catch(() => {});
  assert.equal(states.at(-1).state, 'superseded');
  assert.equal(states.at(-1).restored, false);
  // The stream was stopped with no custom cancel; its own yielded state sends none.
  assert.deepEqual(streams[0].stops, [null]);
});

test('a reclaim by Recover lights is also superseded', async () => {
  const { session, states, streams } = setup();
  await session.start(['#111111']);
  streams[0].options.onHealth({ delivered: false, reason: 'stream-reclaimed' });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(states.at(-1).state, 'superseded');
});

test('failing delivery stays live for 5 seconds, then reports the last error and stops', async () => {
  const { session, states, streams } = setup();
  await session.start(['#111111']);
  const boom = new Error('card unreachable');
  streams[0].stats = { consecutiveFailures: 3, failingForMs: 4900, lastError: boom };
  streams[0].options.onHealth({ delivered: false, lastError: boom });
  assert.equal(session.status().state, 'live');
  assert.equal(session.status().delivered, false);
  streams[0].stats = { consecutiveFailures: 90, failingForMs: 5100, lastError: boom };
  streams[0].options.onHealth({ delivered: false, lastError: boom });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(states.at(-1).state, 'error');
  assert.equal(states.at(-1).error, boom);
  assert.equal(streams[0].stops.length, 1);
});

test('a failure that clears again keeps the session live and delivered', async () => {
  const { session, streams } = setup();
  await session.start(['#111111']);
  streams[0].options.onHealth({ delivered: true });
  streams[0].stats = { consecutiveFailures: 2, failingForMs: 300, lastError: new Error('blip') };
  streams[0].options.onHealth({ delivered: false });
  assert.equal(session.status().delivered, false);
  streams[0].options.onHealth({ delivered: true });
  assert.equal(session.status().state, 'live');
  assert.equal(session.status().delivered, true);
});

test('stop releases the stream with the default cancel and reports restored', async () => {
  const { session, streams } = setup();
  await session.start(['#111111']);
  const result = await session.stop('user');
  assert.deepEqual(streams[0].stops, [null], 'no custom cancel is passed, so the stream sends its own release');
  assert.equal(result.restored, true);
  assert.equal(session.status().state, 'restored');
  assert.equal(session.status().restored, true);
});

test('a release that could not be sent is an error', async () => {
  const failure = new Error('release not delivered');
  const { session } = setup({ failRelease: failure });
  await session.start(['#111111']);
  await assert.rejects(() => session.stop('user'), /release not delivered/);
  assert.equal(session.status().state, 'error');
  assert.equal(session.status().error, failure);
});

test('with the real frame stream, losing the card to another window sends no cancel, and a normal stop sends one', async () => {
  const { createCardFrameStream } = await import('./cardFrameStream.js');
  async function run(supersede) {
    let cancels = 0;
    let onSuperseded = null;
    const wire = { kind: 'custom', sendFrame: async () => ({ ok: true }), sendCancel: async () => { cancels += 1; }, close() {} };
    const coordinator = { claim: ({ onSuperseded: cb }) => { onSuperseded = cb; return { isOwner: () => true, release() {} }; } };
    const states = [];
    const session = createLeanLightsSession({
      host: 'card.local', authority: { transport: 'local-origin' }, onStateChange: next => states.push(next.state),
      createStream: options => createCardFrameStream({
        ...options, transport: wire, ownershipCoordinator: coordinator,
        setIntervalImpl: () => 1, clearIntervalImpl: () => {},
      }),
      getColorProfile: () => null,
    });
    await session.start(['#111111']);
    if (supersede) {
      onSuperseded({ type: 'claim' });
      await new Promise(resolve => setTimeout(resolve, 0));
      await session.stop('user').catch(() => {});
    } else {
      await session.stop('user');
    }
    return { cancels, last: states.at(-1) };
  }
  assert.deepEqual(await run(true), { cancels: 0, last: 'superseded' });
  assert.deepEqual(await run(false), { cancels: 1, last: 'restored' });
});

test('with the real frame stream, a release the card refuses is an error and never restored', async () => {
  const { createCardFrameStream } = await import('./cardFrameStream.js');
  const wire = { kind: 'custom', sendFrame: async () => ({ ok: true }), sendCancel: async () => ({ ok: false, status: 423 }), close() {} };
  const coordinator = { claim: () => ({ isOwner: () => true, release() {} }) };
  const session = createLeanLightsSession({
    host: 'card.local', authority: { transport: 'local-origin' },
    createStream: options => createCardFrameStream({
      ...options, transport: wire, ownershipCoordinator: coordinator,
      setIntervalImpl: () => 1, clearIntervalImpl: () => {},
    }),
    getColorProfile: () => null,
  });
  await session.start(['#111111']);
  await assert.rejects(() => session.stop('user'), /did not accept the release/);
  assert.equal(session.status().state, 'error');
  assert.equal(session.status().restored, false);
});
