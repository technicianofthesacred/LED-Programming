import assert from 'node:assert/strict';
import test from 'node:test';

import { createMemoryLibraryStore } from './_shared/memoryStore.js';
import { handleLibraryRequest } from './_shared/router.js';

async function call(store, {
  identity = { email: 'worker@example.test', role: 'worker', subject: 'worker-subject' },
  method = 'GET',
  path = '/cards',
  body,
  origin = 'https://led.mandalacodes.com',
} = {}) {
  const hasBody = body !== undefined;
  const headers = new Headers({ 'x-lightweaver-request': crypto.randomUUID() });
  if (hasBody) headers.set('content-type', 'application/json');
  if (origin !== null) headers.set('origin', origin);
  const response = await handleLibraryRequest({
    request: new Request(`https://led.mandalacodes.com/api/library${path}`, {
      method,
      headers,
      body: hasBody ? JSON.stringify(body) : undefined,
    }),
    identity,
    store,
    maxBytes: 1024 * 1024,
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { response, payload: await response.json() };
}

const CARD_A = 'lw-b0fe81f61b44';
const CARD_B = 'lw-aaaaaaaaaaaa';
const cardBody = {
  name: 'Hallway piece',
  hostname: 'lightweaver.local',
  address: '192.168.18.70',
  firmwareVersion: '1.2.20',
  buildNumber: 1900,
  projectId: 'lwproj-hall',
  projectTitle: 'Hallway',
};
const userA = {
  accountId: 'acct-a', username: 'a', displayName: 'A', role: 'customer',
  mustChangePassword: false, subject: 'account:acct-a',
};
const userB = { ...userA, accountId: 'acct-b', username: 'b', subject: 'account:acct-b' };

test('account cards require a signed-in identity', async () => {
  const store = createMemoryLibraryStore();
  const list = await call(store, { identity: null });
  assert.equal(list.response.status, 401);
  const put = await call(store, { identity: null, method: 'PUT', path: `/cards/${CARD_A}`, body: cardBody });
  assert.equal(put.response.status, 401);
});

test('account cards refuse invalid ids, addresses, hostnames and unknown fields', async () => {
  const store = createMemoryLibraryStore();
  const put = (body, id = CARD_A) => call(store, { identity: userA, method: 'PUT', path: `/cards/${id}`, body });
  assert.equal((await put(cardBody, 'lw-ABC')).response.status, 400);
  assert.equal((await put(cardBody, 'lw-b0fe81f61b4')).response.status, 400);
  assert.equal((await put(cardBody, 'lw-B0FE81F61B44')).response.status, 400);
  for (const address of [
    '192.168.4.1', '8.8.8.8', 'http://192.168.1.2', '192.168.1.2:80', '127.0.0.1',
    '169.254.1.1', '172.32.0.5', '10.0.0.256', '192.168.1.0', '010.0.0.1', 'lightweaver.local',
  ]) {
    assert.equal((await put({ ...cardBody, address })).response.status, 400, address);
  }
  for (const hostname of ['a.b.local', 'http://x', 'bad host', '-x', 'x'.repeat(64), 'host.example.com']) {
    assert.equal((await put({ ...cardBody, hostname })).response.status, 400, hostname);
  }
  for (const buildNumber of [0, -1, 1.5, '12', Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal((await put({ ...cardBody, buildNumber })).response.status, 400, String(buildNumber));
  }
  assert.equal((await put({ ...cardBody, name: 'x'.repeat(81) })).response.status, 400);
  assert.equal((await put({ ...cardBody, projectTitle: 'x'.repeat(161) })).response.status, 400);
  assert.equal((await put({ ...cardBody, extra: 'no' })).response.status, 400);
  assert.equal((await put({ ...cardBody, lastSeenAt: '2026-01-01T00:00:00.000Z' })).response.status, 400);
  assert.deepEqual((await call(store, { identity: userA })).payload.cards, []);
});

test('account cards upsert, list newest first, update in place and forget', async () => {
  let tick = 0;
  const store = createMemoryLibraryStore({
    now: () => new Date(Date.UTC(2026, 11, 1, 0, 0, tick++)).toISOString(),
  });
  const put = (id, body) => call(store, { identity: userA, method: 'PUT', path: `/cards/${id}`, body });
  const first = await put(CARD_A, cardBody);
  assert.equal(first.response.status, 200);
  assert.equal(first.payload.card.cardId, CARD_A);
  assert.equal(first.payload.card.address, '192.168.18.70');
  await put(CARD_B, { name: 'Other' });
  let cards = (await call(store, { identity: userA })).payload.cards;
  assert.deepEqual(cards.map(card => card.cardId), [CARD_B, CARD_A]);
  assert.equal(cards[0].address, null);

  const again = await put(CARD_A, { ...cardBody, address: '192.168.18.71' });
  assert.equal(again.payload.card.createdAt, first.payload.card.createdAt);
  cards = (await call(store, { identity: userA })).payload.cards;
  assert.deepEqual(cards.map(card => card.cardId), [CARD_A, CARD_B]);
  assert.equal(cards[0].address, '192.168.18.71');

  const forgot = await call(store, { identity: userA, method: 'DELETE', path: `/cards/${CARD_A}` });
  assert.equal(forgot.response.status, 200);
  cards = (await call(store, { identity: userA })).payload.cards;
  assert.deepEqual(cards.map(card => card.cardId), [CARD_B]);
});

test('an account never reads, overwrites or forgets another account cards', async () => {
  const store = createMemoryLibraryStore();
  await call(store, { identity: userA, method: 'PUT', path: `/cards/${CARD_A}`, body: cardBody });
  assert.deepEqual((await call(store, { identity: userB })).payload.cards, []);
  await call(store, { identity: userB, method: 'PUT', path: `/cards/${CARD_A}`, body: { ...cardBody, name: 'Mine now' } });
  await call(store, { identity: userB, method: 'DELETE', path: `/cards/${CARD_A}` });
  const cards = (await call(store, { identity: userA })).payload.cards;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].name, 'Hallway piece');
});

test('account cards refuse cross-origin writes and Access identities keep their own list', async () => {
  const store = createMemoryLibraryStore();
  const blocked = await call(store, {
    identity: userA, method: 'PUT', path: `/cards/${CARD_A}`, body: cardBody, origin: 'https://evil.example',
  });
  assert.equal(blocked.response.status, 403);
  await call(store, { method: 'PUT', path: `/cards/${CARD_A}`, body: cardBody });
  assert.equal((await call(store)).payload.cards.length, 1);
  assert.equal((await call(store, { identity: userA })).payload.cards.length, 0);
});

test('an account keeps its 64 most recently seen cards', async () => {
  let tick = 0;
  const store = createMemoryLibraryStore({
    now: () => new Date(Date.UTC(2026, 11, 1, 0, 0, tick++)).toISOString(),
  });
  const id = n => `lw-${n.toString(16).padStart(12, '0')}`;
  for (let n = 0; n < 66; n += 1) {
    await call(store, { identity: userA, method: 'PUT', path: `/cards/${id(n)}`, body: { name: `Card ${n}` } });
  }
  const cards = (await call(store, { identity: userA })).payload.cards;
  assert.equal(cards.length, 64);
  assert.equal(cards[0].cardId, id(65));
  assert.equal(cards.some(card => card.cardId === id(0) || card.cardId === id(1)), false);
});
