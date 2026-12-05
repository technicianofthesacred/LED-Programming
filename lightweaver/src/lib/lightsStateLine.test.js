import test from 'node:test';
import assert from 'node:assert/strict';
import { lightsStateOf, RECONNECTING_LINE, liveStreamProblem } from './lightsStateLine.js';

test('a live stream that is taking frames says On the lights', () => {
  assert.deepEqual(lightsStateOf({ wanted: true, live: { state: 'live', delivered: true, stalledMs: 0 } }), { tone: 'live', text: 'On the lights' });
});

test('a live stream that has stopped taking frames says it is reconnecting, then On the lights again', () => {
  const stalled = lightsStateOf({ wanted: true, live: { state: 'live', delivered: false, stalledMs: 1800 } });
  assert.deepEqual(stalled, { tone: 'reconnecting', text: RECONNECTING_LINE });
  assert.equal(lightsStateOf({ wanted: true, live: { state: 'live', delivered: true, stalledMs: 0 } }).text, 'On the lights');
});

test('a live stream still waiting for its first frame says Starting, not reconnecting', () => {
  assert.deepEqual(lightsStateOf({ wanted: true, live: { state: 'live', delivered: false, stalledMs: 0 } }), { tone: 'starting', text: 'Starting' });
});

test('nothing is said when the control is not wanted, and a reason always wins', () => {
  assert.equal(lightsStateOf({ wanted: false, live: { state: 'live', delivered: true } }), null);
  assert.equal(lightsStateOf({ wanted: true, live: { state: 'live', delivered: true }, reason: 'No card' }).text, 'No card');
});

test('reconnecting is not a problem and a superseded stream is', () => {
  assert.equal(liveStreamProblem({ state: 'reconnecting' }), '');
  assert.ok(liveStreamProblem({ state: 'superseded', error: new Error('Another Studio window took the lights.') }));
});
