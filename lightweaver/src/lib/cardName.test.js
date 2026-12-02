import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CARD_NAME_MAX_BYTES, CardNameError, cardNameFromStatus, normalizeCardNameInput, supportsCardName, writeCardName,
} from './cardName.js';
import { cardDisplayName, pickCardName, shortCardName } from './cardDisplayName.js';
import { normalizeCardReadiness } from './cardReadiness.js';
import { normalizeCardIdentity } from './cardIdentity.js';
import { pickerCardName } from './cardPicker.js';
import { accountCardToSave } from './accountCardRecord.js';

const CARD_STATUS = {
  app: 'Lightweaver', cardId: 'lw-b0fe81f61b44', firmwareVersion: '1.2.21', buildId: 'a'.repeat(40), buildNumber: 3300,
  bootId: 'boot-1', provisioningContractVersion: 1, piece: { id: 'p1', name: 'Hall lotus' }, projectId: 'p1',
};

test('a card name is at most 32 bytes of printable text', () => {
  assert.equal(CARD_NAME_MAX_BYTES, 32);
  assert.deepEqual(normalizeCardNameInput('  Hallway  '), { ok: true, reason: '', name: 'Hallway' });
  assert.deepEqual(normalizeCardNameInput(''), { ok: true, reason: '', name: '' });
  assert.equal(normalizeCardNameInput('a'.repeat(32)).ok, true);
  assert.equal(normalizeCardNameInput('a'.repeat(33)).reason, 'too-long');
  assert.equal(normalizeCardNameInput('é'.repeat(16)).ok, true);
  assert.equal(normalizeCardNameInput('é'.repeat(17)).reason, 'too-long');
  assert.equal(normalizeCardNameInput('two\nlines').reason, 'not-printable');
  assert.equal(normalizeCardNameInput('tab\there').reason, 'not-printable');
  assert.equal(normalizeCardNameInput('bidi‮evil').reason, 'not-printable');
  assert.equal(normalizeCardNameInput('line sep').reason, 'not-printable');
  assert.equal(normalizeCardNameInput('Café ✨').ok, true);
});

test('only a card that advertises the capability has its cardName read', () => {
  const capable = { ...CARD_STATUS, capabilities: { cardName: 1 }, cardName: ' Hallway ' };
  assert.equal(supportsCardName(capable), true);
  assert.equal(cardNameFromStatus(capable), 'Hallway');
  // An older source that puts the project name under cardName is not a card name.
  assert.equal(supportsCardName({ ...CARD_STATUS, cardName: 'Hall lotus' }), false);
  assert.equal(cardNameFromStatus({ ...CARD_STATUS, cardName: 'Hall lotus' }), '');
  assert.equal(cardNameFromStatus({ ...CARD_STATUS, capabilities: { cardName: 1 }, cardName: '' }), '');
});

test('readiness carries the card name only from a card that has the capability', () => {
  const named = normalizeCardReadiness({ ...CARD_STATUS, capabilities: { cardName: 1 }, cardName: 'Hallway' });
  assert.equal(named.cardNameSupported, true);
  assert.equal(named.cardName, 'Hallway');
  const unnamed = normalizeCardReadiness({ ...CARD_STATUS, capabilities: { cardName: 1 }, cardName: '' });
  assert.equal(unnamed.cardNameSupported, true);
  assert.equal('cardName' in unnamed, false);
  const older = normalizeCardReadiness({ ...CARD_STATUS, cardName: 'Hall lotus' });
  assert.equal('cardNameSupported' in older, false);
  assert.equal('cardName' in older, false);
});

test('the project name stays the project name when the card has a name of its own', () => {
  const own = normalizeCardIdentity({ ...CARD_STATUS, capabilities: { cardName: 1 }, cardName: 'Hallway' }, '192.168.18.70');
  assert.equal(own.name, 'Hall lotus');
  // Older sources used cardName for the project's name; that still works.
  const legacy = normalizeCardIdentity({ app: 'Lightweaver', cardId: 'lw-b0fe81f61b44', cardName: 'Workflow card' }, '192.168.18.70');
  assert.equal(legacy.name, 'Workflow card');
});

test('one rule names a card: its own name, then this browser, then the account, then the fallback', () => {
  assert.equal(pickCardName({ cardName: 'Hallway', label: 'Mine', accountName: 'Theirs', fallback: 'Hall lotus' }), 'Hallway');
  assert.equal(pickCardName({ cardName: '', label: 'Mine', accountName: 'Theirs', fallback: 'Hall lotus' }), 'Mine');
  assert.equal(pickCardName({ label: '  ', accountName: 'Theirs', fallback: 'Hall lotus' }), 'Theirs');
  assert.equal(pickCardName({ fallback: 'Hall lotus' }), 'Hall lotus');
  assert.equal(pickCardName({}), '');
  const id = 'lw-b0fe81f61b44';
  const store = entries => ({ getItem: key => (key in entries ? entries[key] : null) });
  const label = { [`lw_card_picker_label_v1:${id}`]: 'Mine' };
  const remembered = { [`lw_card_picker_card_v1:${id}`]: JSON.stringify({ id, cardName: 'Hallway' }) };
  assert.equal(cardDisplayName(id, store({ ...label, ...remembered })), 'Hallway');
  assert.equal(cardDisplayName(id, store(label)), 'Mine');
  assert.equal(cardDisplayName(id, store(label), { cardName: 'Live name' }), 'Live name');
  assert.equal(cardDisplayName(id, store({}), { accountName: 'Theirs' }), 'Theirs');
  assert.equal(cardDisplayName(id, store({})), shortCardName(id));
  assert.equal(pickerCardName({ cardName: 'Hallway', label: 'Mine', name: 'Hall lotus' }), 'Hallway');
  assert.equal(pickerCardName({ cardName: '', label: 'Mine', name: 'Hall lotus' }), 'Mine');
  assert.equal(pickerCardName({ name: 'Hall lotus' }), 'Hall lotus');
  assert.equal(pickerCardName({}), 'Lightweaver');
});

test('an account row records the card name when the card has one', () => {
  const link = {
    state: 'connected-direct', host: '192.168.18.70', card: { id: 'lw-b0fe81f61b44', name: 'Hall lotus' },
    readiness: { ...CARD_STATUS, cardId: 'lw-b0fe81f61b44', cardNameSupported: true, cardName: 'Hallway' },
    expectedCard: null,
  };
  const session = { status: 'authenticated' };
  const decision = accountCardToSave({ link: { ...link, readiness: normalizeCardReadiness({
    ...CARD_STATUS, capabilities: { cardName: 1 }, cardName: 'Hallway', wifi: { transport: 'station', transition: 'station',
      transitionPending: false, ip: '192.168.18.70' } }) }, session, label: 'Mine', accountName: 'Theirs' });
  assert.equal(decision?.fields.name, 'Hallway');
  const without = accountCardToSave({ link: { ...link, readiness: normalizeCardReadiness({ ...CARD_STATUS, wifi: {
    transport: 'station', transition: 'station', transitionPending: false, ip: '192.168.18.70' } }) }, session, label: 'Mine', accountName: 'Theirs' });
  assert.equal(without?.fields.name, 'Mine');
});

function writeFixtures({ status = 200, body = { ok: true, cardName: 'Hallway' } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetchImpl, guardImpl: async () => {} };
}

test('writing the card name posts it as JSON to the card, with no touch or confirmation', async () => {
  const { calls, fetchImpl, guardImpl } = writeFixtures();
  const result = await writeCardName({ host: '192.168.18.70', name: '  Hallway ', fetchImpl, guardImpl });
  assert.deepEqual(result, { ok: true, cardName: 'Hallway' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/(?:exact\/v1\/)?card-name$/);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { cardName: 'Hallway' });
});

test('writing a name the card refuses, or does not confirm, is an error and an invalid name is never sent', async () => {
  const refused = writeFixtures({ status: 400, body: { ok: false, error: 'card name must be printable text' } });
  await assert.rejects(writeCardName({ host: '192.168.18.70', name: 'Hallway', ...refused }), { reason: 'refused' });
  const mismatch = writeFixtures({ body: { ok: true, cardName: 'Other' } });
  await assert.rejects(writeCardName({ host: '192.168.18.70', name: 'Hallway', ...mismatch }), { reason: 'unacknowledged' });
  const never = writeFixtures();
  await assert.rejects(writeCardName({ host: '192.168.18.70', name: 'x'.repeat(40), ...never }),
    error => error instanceof CardNameError && error.reason === 'too-long');
  await assert.rejects(writeCardName({ host: '192.168.18.70', name: 'a\nb', ...never }), { reason: 'not-printable' });
  assert.equal(never.calls.length, 0);
});

test('clearing the name writes an empty string', async () => {
  const cleared = writeFixtures({ body: { ok: true, cardName: '' } });
  const result = await writeCardName({ host: '192.168.18.70', name: '   ', ...cleared });
  assert.equal(result.cardName, '');
  assert.deepEqual(JSON.parse(cleared.calls[0].init.body), { cardName: '' });
});

test('over the bridge the name is relayed as a card-name request', async () => {
  const calls = [];
  const bridgeRequestImpl = async (type, payload, options) => { calls.push({ type, payload, options }); return { ok: true, cardName: 'Hallway' }; };
  const result = await writeCardName({ host: '192.168.18.70', name: ' Hallway ', transport: 'bridge', bridgeRequestImpl, bridgeVersion: 10 });
  assert.deepEqual(result, { ok: true, cardName: 'Hallway' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'card-name');
  assert.deepEqual(calls[0].payload, { cardName: 'Hallway' });
  assert.equal(calls[0].options.host, '192.168.18.70');
});

test('a bridge older than version 10 keeps the name Studio-side and says why', async () => {
  let sent = 0;
  const bridgeRequestImpl = async () => { sent += 1; return { ok: true, cardName: 'Hallway' }; };
  await assert.rejects(
    writeCardName({ host: '192.168.18.70', name: 'Hallway', transport: 'bridge', bridgeRequestImpl, bridgeVersion: 9 }),
    error => error instanceof CardNameError && error.reason === 'bridge-too-old'
      && error.message === 'This card needs its next update before it can take the name over Wi-Fi.',
  );
  assert.equal(sent, 0);
});

test('a bridge reply that does not echo the name is unacknowledged, a refusal is refused', async () => {
  const base = { host: '192.168.18.70', name: 'Hallway', transport: 'bridge', bridgeVersion: 10 };
  await assert.rejects(writeCardName({ ...base, bridgeRequestImpl: async () => ({ ok: true, cardName: 'Other' }) }), { reason: 'unacknowledged' });
  await assert.rejects(writeCardName({ ...base, bridgeRequestImpl: async () => ({ ok: false, error: 'no' }) }), { reason: 'refused' });
});
