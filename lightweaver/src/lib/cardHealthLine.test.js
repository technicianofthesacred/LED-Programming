import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveCardHealthLine } from './cardHealthLine.js';

const texts = facts => facts.map(fact => fact.text);

test('says everything is fine in three short facts', () => {
  const facts = deriveCardHealthLine({
    link: { state: 'matches' },
    firmwareStatus: { state: 'current' },
    sessionStatus: 'authenticated',
  });
  assert.deepEqual(texts(facts), ['Project matches', 'Firmware current', 'Saved online']);
  assert.ok(facts.every(fact => fact.tone === 'ok'));
});

test('flags a differing project, an available update and an unsaved project', () => {
  const facts = deriveCardHealthLine({
    link: { state: 'different-in-library' },
    firmwareStatus: { state: 'update-available', actionable: true },
    sessionStatus: 'authenticated',
  });
  assert.deepEqual(texts(facts), ['Project differs', 'Update available']);
  assert.ok(facts.every(fact => fact.tone === 'attention'));
  const unsaved = deriveCardHealthLine({ link: { state: 'matches', notInLibrary: true }, sessionStatus: 'authenticated' });
  const online = unsaved.find(fact => fact.id === 'online');
  assert.equal(online.text, 'Not saved online');
  assert.equal(online.tone, 'attention');
});

test('names a blank card and a signed-out browser', () => {
  const facts = deriveCardHealthLine({ link: { state: 'blank' }, sessionStatus: 'unauthenticated' });
  assert.deepEqual(texts(facts), ['No project', 'Signed out']);
});

test('says Signed out once the session has answered, and only waits while it loads', () => {
  const online = status => deriveCardHealthLine({ link: { state: 'matches' }, sessionStatus: status }).find(fact => fact.id === 'online');
  assert.equal(online('error').text, 'Signed out');
  assert.equal(online('unauthenticated').tone, 'attention');
  assert.equal(online('loading'), undefined);
  assert.equal(online(''), undefined);
});

test('says nothing without an answering card', () => {
  assert.deepEqual(deriveCardHealthLine({ sessionStatus: 'unauthenticated', firmwareStatus: { state: 'current' } }), []);
});

test('leaves out what is still unknown', () => {
  assert.deepEqual(deriveCardHealthLine({}), []);
  assert.deepEqual(
    texts(deriveCardHealthLine({ link: { state: 'matches' }, sessionStatus: 'loading', firmwareStatus: { state: 'unknown' } })),
    ['Project matches'],
  );
  assert.deepEqual(deriveCardHealthLine({ firmwareStatus: { state: 'update-available', actionable: false } }), []);
});

test('the same project with changes the card does not play says so, never "matches"', () => {
  const facts = deriveCardHealthLine({
    link: { state: 'matches', changesNotOnCard: true },
    firmwareStatus: { state: 'current' },
    sessionStatus: 'authenticated',
  });
  assert.deepEqual(facts.map(fact => fact.text), ['Changes not on card', 'Firmware current']);
  assert.equal(facts[0].tone, 'attention');
});
