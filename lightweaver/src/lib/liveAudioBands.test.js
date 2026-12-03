import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LIVE_AUDIO_MAX_HZ,
  MIC_FAILED_MESSAGE,
  MIC_REFUSED_MESSAGE,
  MIC_UNAVAILABLE_MESSAGE,
  SILENT_BANDS,
  bandsFromFeatures,
  createLiveAudioBands,
} from './liveAudioBands.js';

function makeRig({ micError = null, fill = 0 } = {}) {
  const rig = {
    clock: 0,
    frames: new Map(),
    nextFrame: 1,
    cancelled: [],
    contexts: [],
    tracks: [],
    streams: [],
    emitted: [],
    errors: [],
    fill,
  };
  rig.AudioContextCtor = class FakeAudioContext {
    constructor() {
      this.sampleRate = 44100;
      this.state = 'suspended';
      this.closed = false;
      this.sources = [];
      this.analysers = [];
      rig.contexts.push(this);
    }
    async resume() { this.state = 'running'; }
    async close() { this.closed = true; this.state = 'closed'; }
    createAnalyser() {
      const analyser = {
        context: this,
        fftSize: 0,
        smoothingTimeConstant: 0,
        disconnected: false,
        get frequencyBinCount() { return this.fftSize / 2; },
        getByteFrequencyData(buffer) { buffer.fill(rig.fill); },
        disconnect() { this.disconnected = true; },
      };
      this.analysers.push(analyser);
      return analyser;
    }
    createMediaStreamSource(stream) {
      const source = {
        stream,
        connectedTo: null,
        disconnected: false,
        connect(node) { this.connectedTo = node; },
        disconnect() { this.disconnected = true; },
      };
      this.sources.push(source);
      return source;
    }
  };
  rig.getUserMedia = async constraints => {
    rig.constraints = constraints;
    if (micError) throw micError;
    const track = { stopped: false, stop() { this.stopped = true; } };
    rig.tracks.push(track);
    const stream = { getTracks: () => [track] };
    rig.streams.push(stream);
    return stream;
  };
  rig.requestFrame = callback => {
    const handle = rig.nextFrame++;
    rig.frames.set(handle, callback);
    return handle;
  };
  rig.cancelFrame = handle => {
    rig.cancelled.push(handle);
    rig.frames.delete(handle);
  };
  // Advance the fake display by `ms` and run whichever frame is waiting.
  rig.step = ms => {
    rig.clock += ms;
    const [handle, callback] = [...rig.frames][0] || [];
    if (!callback) return false;
    rig.frames.delete(handle);
    callback();
    return true;
  };
  rig.engine = () => createLiveAudioBands({
    getUserMedia: constraints => rig.getUserMedia(constraints),
    AudioContextCtor: rig.AudioContextCtor,
    now: () => rig.clock,
    onBands: bands => rig.emitted.push({ at: rig.clock, bands }),
    onError: failure => rig.errors.push(failure),
    requestFrame: rig.requestFrame,
    cancelFrame: rig.cancelFrame,
  });
  return rig;
}

test('maps Show features onto bass, mid, hi and energy, clamped and rounded', () => {
  assert.deepEqual(
    bandsFromFeatures({ bass: 0.123456, mid: 2, high: 0.5, energy: -1, flux: 0.9 }),
    { bass: 0.12, mid: 1, hi: 0.5, energy: 0 },
  );
  assert.deepEqual(bandsFromFeatures(null), { bass: 0, mid: 0, hi: 0, energy: 0 });
  assert.deepEqual(bandsFromFeatures({ bass: Number.NaN }), { bass: 0, mid: 0, hi: 0, energy: 0 });
  assert.ok(Object.isFrozen(SILENT_BANDS));
});

test('start opens the microphone raw, never routes it to the speakers, and reports ok', async () => {
  const rig = makeRig();
  const engine = rig.engine();
  assert.deepEqual(await engine.start(), { ok: true });
  assert.equal(engine.isActive(), true);
  assert.deepEqual(rig.constraints, {
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const [context] = rig.contexts;
  assert.equal(context.state, 'running');
  assert.equal(context.analysers[0].fftSize, 2048);
  assert.equal(context.sources[0].connectedTo, context.analysers[0]);
  assert.equal(rig.contexts.length, 1);
  // a second start while listening is a no-op
  assert.deepEqual(await engine.start(), { ok: true });
  assert.equal(rig.contexts.length, 1);
  engine.stop();
});

test('bands are throttled to about 30 a second even when frames arrive at 60', async () => {
  const rig = makeRig({ fill: 120 });
  const engine = rig.engine();
  await engine.start();
  rig.clock = 1000;
  // two seconds of 60 Hz animation frames
  for (let i = 0; i < 120; i += 1) rig.step(1000 / 60);
  assert.ok(rig.emitted.length >= 55 && rig.emitted.length <= 61,
    `about 30 per second over two seconds, got ${rig.emitted.length}`);
  for (let i = 1; i < rig.emitted.length; i += 1) {
    const gap = rig.emitted[i].at - rig.emitted[i - 1].at;
    assert.ok(gap >= 1000 / LIVE_AUDIO_MAX_HZ - 3, `gap ${gap} ms is about one 30 Hz period or more`);
  }
  for (const { bands } of rig.emitted) {
    assert.deepEqual(Object.keys(bands).sort(), ['bass', 'energy', 'hi', 'mid']);
    for (const level of Object.values(bands)) assert.ok(level >= 0 && level <= 1);
  }
  engine.stop();
});

test('a loud analyser reaches the bands through the tuned Show features', async () => {
  const rig = makeRig({ fill: 255 });
  const engine = rig.engine();
  await engine.start();
  rig.clock = 100;
  for (let i = 0; i < 60; i += 1) rig.step(33);
  const last = rig.emitted.at(-1).bands;
  assert.ok(last.bass > 0 && last.mid > 0 && last.hi > 0 && last.energy > 0, JSON.stringify(last));
  engine.stop();
});

test('stop releases every track, cancels the frame, disconnects and closes the context', async () => {
  const rig = makeRig();
  const engine = rig.engine();
  await engine.start();
  rig.step(40);
  engine.stop();
  assert.equal(engine.isActive(), false);
  assert.ok(rig.tracks.every(track => track.stopped), 'tracks stopped');
  assert.equal(rig.contexts[0].closed, true);
  assert.ok(rig.contexts[0].sources[0].disconnected);
  assert.ok(rig.contexts[0].analysers[0].disconnected);
  assert.equal(rig.frames.size, 0, 'no animation frame left waiting');
  const emittedBefore = rig.emitted.length;
  rig.step(100);
  assert.equal(rig.emitted.length, emittedBefore, 'nothing is reported after stop');
  engine.stop(); // safe to repeat
  assert.equal(rig.contexts[0].closed, true);
});

test('stop while the permission prompt is open releases the stream when it arrives', async () => {
  const rig = makeRig();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const slow = rig.getUserMedia;
  rig.getUserMedia = async constraints => { await gate; return slow(constraints); };
  const engine = rig.engine();
  const starting = engine.start();
  await Promise.resolve();
  engine.stop();
  release();
  const result = await starting;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'cancelled');
  assert.ok(rig.tracks.every(track => track.stopped));
  assert.equal(rig.contexts[0].closed, true);
  assert.equal(rig.frames.size, 0);
  assert.equal(rig.errors.length, 0, 'cancelling is not an error');
});

test('a refused microphone reports the plain sentence and leaves nothing open', async () => {
  const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  const rig = makeRig({ micError: denied });
  const engine = rig.engine();
  const result = await engine.start();
  assert.deepEqual(result, { ok: false, reason: 'denied', message: MIC_REFUSED_MESSAGE });
  assert.equal(MIC_REFUSED_MESSAGE, "Studio can't hear: the microphone was not allowed.");
  assert.deepEqual(rig.errors, [{ reason: 'denied', message: MIC_REFUSED_MESSAGE }]);
  assert.equal(engine.isActive(), false);
  assert.equal(rig.contexts[0].closed, true);
  assert.equal(rig.frames.size, 0);
  assert.equal(rig.emitted.length, 0);
});

test('missing microphone support and other failures have their own sentences', async () => {
  const none = createLiveAudioBands({ getUserMedia: undefined, AudioContextCtor: undefined });
  assert.deepEqual(await none.start(), { ok: false, reason: 'unavailable', message: MIC_UNAVAILABLE_MESSAGE });
  const rig = makeRig({ micError: Object.assign(new Error('busy'), { name: 'NotReadableError' }) });
  assert.deepEqual(await rig.engine().start(), { ok: false, reason: 'failed', message: MIC_FAILED_MESSAGE });
});

test('after a refusal the engine can start again', async () => {
  const rig = makeRig({ micError: Object.assign(new Error('no'), { name: 'NotAllowedError' }) });
  const engine = rig.engine();
  assert.equal((await engine.start()).ok, false);
  rig.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] });
  assert.equal((await engine.start()).ok, true);
  engine.stop();
});
