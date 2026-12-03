import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountPickerRecords,
  canOpenPickerCard,
  directProbingBlocked,
  forgetPickerCard,
  mergeAccountCards,
  openPickerCard,
  pickerCardOpenAddress,
  pickerCardName,
  readCardPickerRecords,
  readPickerLabel,
  rememberPickerCard,
  renamePickerCard,
  searchPickerCards,
  selectPickerCard,
  syncAccountLabels,
} from './cardPicker.js';
import { CARD_IDENTITY_STORAGE_KEY, persistCardIdentity, readPersistedCardIdentity } from './cardIdentity.js';
import { resetCardWriteLeaseRegistryForTests } from './cardWriteLease.js';
import { cardProjectFingerprint } from './cardProjectResolver.js';
import { createDefaultProject } from './projectModel.js';
import { PROJECT_LIBRARY_STORAGE_KEY } from './projectStorage.js';

const cardA = 'lw-11111111a123';
const cardB = 'lw-22222222b123';
const cardC = 'lw-33333333c123';
const hostA = '192.168.33.10';
const hostB = '192.168.33.11';
const hostC = '192.168.33.12';

function storageFixture(t) {
  const values = new Map();
  const storage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const previous = globalThis.window;
  globalThis.window = { localStorage: storage };
  t.after(() => {
    resetCardWriteLeaseRegistryForTests();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return storage;
}

function status(cardId, fields = {}) {
  return {
    app: 'Lightweaver', provisioningContractVersion: 1,
    cardId, firmwareVersion: '1.2.15', buildId: 'test-build', bootId: 'boot-1',
    runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true, projectId: 'evening-loop',
    piece: { name: 'Device nickname', hostname: 'lightweaver' },
    ...fields,
  };
}

function routeStatuses(routes, requests) {
  return async (url, init) => {
    requests.push({ url, init });
    const body = routes[new URL(url).hostname];
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  };
}

test('reads the single-card pairing and keeps duplicate labels with their original hardware through a project and address change', t => {
  storageFixture(t);
  persistCardIdentity({ id: cardA, address: hostA, name: 'Existing label' });
  assert.equal(readCardPickerRecords()[0].id, cardA);
  assert.ok(renamePickerCard(cardA, 'Lotus'));
  assert.ok(rememberPickerCard({ id: cardB, host: hostB, address: hostB }));
  assert.ok(renamePickerCard(cardB, 'Lotus'));
  assert.ok(rememberPickerCard({ id: cardA, host: hostC, address: hostC, projectId: 'next-project' }));
  const cards = readCardPickerRecords();
  assert.deepEqual(cards.map(card => card.label), ['Lotus', 'Lotus']);
  assert.equal(cards.find(card => card.id === cardA).address, hostC);
  assert.equal(cards.find(card => card.id === cardA).projectId, 'next-project');
  assert.equal(cards.find(card => card.id === cardB).address, hostB);
  assert.equal(readPersistedCardIdentity().address, hostA);
  assert.ok(renamePickerCard(cardA, ''));
  assert.equal(readCardPickerRecords().find(card => card.id === cardA).label, '');
});

test('collects three hardware IDs in one search and deduplicates shared hostname replies', async t => {
  storageFixture(t);
  const requests = [];
  const found = [];
  const result = await searchPickerCards({
    hosts: [hostA], sweep: true, onCard: card => found.push(card.id),
    fetchImpl: routeStatuses({
      [hostA]: status(cardA),
      [hostB]: status(cardB, { provisioningContractVersion: 0 }),
      [hostC]: status(cardC),
      'lightweaver.local': status(cardA),
    }, requests),
  });
  assert.deepEqual(result.cards.map(card => card.id).sort(), [cardA, cardB, cardC]);
  assert.deepEqual(found.sort(), [cardA, cardB, cardC]);
  assert.equal(result.cards.find(card => card.id === cardB).incompatible, true);
  assert.equal(result.cards.find(card => card.id === cardA).projectId, 'evening-loop');
  assert.equal(result.cards.find(card => card.id === cardA).projectTitle, '');
  assert.ok(requests.every(({ url, init }) => (
    new URL(url).pathname === '/api/status' && init.method === 'GET' &&
    init.cache === 'no-store' && init.redirect === 'error'
  )));
  assert.equal(readPersistedCardIdentity(), null);
});

test('manual address verification sends only fresh reads and leaves the active card pairing intact', async t => {
  storageFixture(t);
  persistCardIdentity({ id: cardA, address: hostA });
  const requests = [];
  const fetchImpl = routeStatuses({ [hostB]: status(cardB), [hostC]: status(cardC) }, requests);
  const card = { id: cardB, host: hostB };
  const selected = await selectPickerCard(card, { fetchImpl });
  assert.equal(selected.ok, true);
  assert.equal(selected.card.id, cardB);
  assert.equal(readPersistedCardIdentity().id, cardA);

  const wrong = await selectPickerCard({ ...card, host: hostC }, { fetchImpl });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, 'wrong-card');
  assert.equal(readPersistedCardIdentity().address, hostA);
  assert.deepEqual(requests.map(({ init }) => init.method), ['GET', 'GET']);
});

test('a card with a name of its own shows it ahead of this browser label, and the project name stays the project name', async t => {
  storageFixture(t);
  const requests = [];
  const fetchImpl = routeStatuses({
    [hostA]: status(cardA, { capabilities: { cardName: 1 }, cardName: 'Hallway' }),
    [hostB]: status(cardB, { cardName: 'Old project name' }),
    [hostC]: status(cardC, { capabilities: { cardName: 1 }, cardName: '' }),
  }, requests);
  const result = await searchPickerCards({ hosts: [hostA, hostB, hostC], fetchImpl });
  const byId = id => result.cards.find(card => card.id === id);
  assert.equal(byId(cardA).cardName, 'Hallway');
  assert.equal(byId(cardA).name, 'Device nickname');
  assert.equal(pickerCardName({ ...byId(cardA), label: 'My label' }), 'Hallway');
  // A card without the capability never has a card name, whatever it sends.
  assert.equal(byId(cardB).cardName, '');
  assert.equal(pickerCardName({ ...byId(cardB), label: 'My label' }), 'My label');
  assert.equal(byId(cardC).cardName, '');
  assert.equal(pickerCardName(byId(cardC)), 'Device nickname');
  // It is remembered with the card, so the name still shows before the next probe.
  assert.ok(rememberPickerCard(byId(cardA)));
  assert.equal(readCardPickerRecords().find(card => card.id === cardA).cardName, 'Hallway');
  // Account rows lend a label; the card's own name still wins over it.
  const merged = mergeAccountCards(readCardPickerRecords(), [{ cardId: cardA, name: 'Account name' }]);
  assert.equal(pickerCardName(merged.find(card => card.id === cardA)), 'Hallway');
});

test('failed, cancelled, or non-Lightweaver replies cannot create verified rows', async t => {
  storageFixture(t);
  const requests = [];
  const fetchImpl = routeStatuses({
    [hostA]: status(cardA, { app: 'Other' }),
    [hostB]: status('not-a-hardware-id'),
  }, requests);
  const result = await searchPickerCards({ hosts: [hostA, hostB, 'example.com'], fetchImpl });
  assert.deepEqual(result.cards, []);
  assert.ok(requests.every(({ url }) => !url.includes('example.com')));
  const controller = new AbortController();
  controller.abort();
  const selected = await selectPickerCard({ id: cardC, host: hostC }, { fetchImpl, signal: controller.signal });
  assert.equal(selected.reason, 'cancelled');
  assert.ok(!requests.some(({ url }) => url.includes(hostC)));
});

test('a fresh gallery can seed discovery from the station IP behind the shared hostname', async t => {
  storageFixture(t);
  const requests = [];
  const station = { transport: 'station', transition: 'station', transitionPending: false, stationIp: hostA };
  const result = await searchPickerCards({
    sweep: true,
    fetchImpl: routeStatuses({
      'lightweaver.local': status(cardA, { wifi: station }),
      [hostA]: status(cardA),
      [hostB]: status(cardB),
      [hostC]: status(cardC),
    }, requests),
  });
  assert.deepEqual(result.cards.map(card => card.id).sort(), [cardA, cardB, cardC]);
  assert.equal(result.cards.find(card => card.id === cardA).host, hostA);
});

test('checks the station address in a shared-name reply against that exact card before scanning', async t => {
  storageFixture(t);
  const requests = [];
  const station = { transport: 'station', transition: 'station', transitionPending: false, stationIp: hostB };
  const result = await searchPickerCards({
    sweep: true,
    fetchImpl: routeStatuses({
      'lightweaver.local': status(cardA, { wifi: station }),
      [hostB]: status(cardB),
    }, requests),
  });
  assert.deepEqual(result.cards.map(card => card.id), [cardA]);
  assert.deepEqual(requests.map(({ url }) => new URL(url).hostname), ['lightweaver.local', hostB]);
});

test('uses the installed project title only when the browser project matches card evidence', async t => {
  const storage = storageFixture(t);
  const project = { ...createDefaultProject(), id: 'evening-loop', name: 'Evening Loop' };
  storage.setItem(PROJECT_LIBRARY_STORAGE_KEY, JSON.stringify({ records: [{ id: 'saved', project }] }));
  const fingerprint = cardProjectFingerprint(project);
  assert.ok(fingerprint);
  const result = await searchPickerCards({
    hosts: [hostA, hostB],
    fetchImpl: routeStatuses({
      [hostA]: status(cardA, { projectRevision: 3, projectFingerprint: fingerprint }),
      [hostB]: status(cardB, { projectRevision: 4, projectFingerprint: 'f'.repeat(16) }),
    }, []),
  });
  assert.equal(result.cards.find(card => card.id === cardA).projectTitle, 'Evening Loop');
  assert.equal(result.cards.find(card => card.id === cardB).projectTitle, '');
});

test('an explicit exact-capable switch selects the fresh hardware and persists its write protection', async t => {
  const storage = storageFixture(t);
  const { getSharedCardLink } = await import('./cardLink.js');
  const link = getSharedCardLink();
  t.after(() => link.destroy());
  persistCardIdentity({ id: cardA, address: hostA });
  const result = await selectPickerCard({ id: cardB, host: hostB }, {
    connect: true,
    fetchImpl: routeStatuses({
      [hostB]: status(cardB, { capabilities: { exactWrites: { version: 1 } } }),
    }, []),
  });
  assert.equal(result.ok, true);
  assert.equal(result.connected, true);
  assert.equal(link.getState().card.id, cardB);
  assert.equal(link.getState().validatedBootId, 'boot-1');
  assert.equal(readPersistedCardIdentity().id, cardB);
  assert.equal(readPersistedCardIdentity().exactWritesRequired, true);

  persistCardIdentity({ id: cardB, address: hostC });
  assert.equal(readPersistedCardIdentity().exactWritesRequired, true);
  persistCardIdentity({ id: cardA, address: hostA });
  assert.equal(readPersistedCardIdentity().exactWritesRequired, undefined);
  persistCardIdentity({ id: cardB, address: hostB }, { storage });
  assert.equal(readPersistedCardIdentity().exactWritesRequired, true);
});

test('a changed or unsupported route cannot switch the active card', async t => {
  storageFixture(t);
  persistCardIdentity({ id: cardA, address: hostA });
  const selected = await selectPickerCard({ id: cardB, host: hostB }, {
    connect: true,
    fetchImpl: routeStatuses({ [hostB]: status(cardB) }, []),
  });
  assert.equal(selected.ok, false);
  assert.equal(selected.reason, 'exact-writes-unavailable');
  assert.equal(readPersistedCardIdentity().id, cardA);
});

test('an exact selection cannot replace a newer active pairing after a late response', async t => {
  storageFixture(t);
  persistCardIdentity({ id: cardA, address: hostA });
  const compatible = status(cardB, { capabilities: { exactWrites: { version: 1 } } });
  let releaseResponse;
  const pending = new Promise(resolve => { releaseResponse = resolve; });
  const selected = selectPickerCard({ id: cardB, host: hostB }, {
    connect: true,
    fetchImpl: async () => { await pending; return { ok: true, json: async () => compatible }; },
  });
  persistCardIdentity({ id: cardC, address: hostC });
  releaseResponse();
  assert.equal((await selected).reason, 'connection-superseded');
  assert.equal(readPersistedCardIdentity().id, cardC);
});

test('an exact selection leaves the previous pairing intact when storage refuses the selected identity', async t => {
  const storage = storageFixture(t);
  persistCardIdentity({ id: cardA, address: hostA });
  const setItem = storage.setItem;
  storage.setItem = (key, value) => {
    if (key === CARD_IDENTITY_STORAGE_KEY) throw new Error('storage full');
    return setItem(key, value);
  };
  const selected = await selectPickerCard({ id: cardB, host: hostB }, {
    connect: true,
    fetchImpl: routeStatuses({
      [hostB]: status(cardB, { capabilities: { exactWrites: { version: 1 } } }),
    }, []),
  });
  assert.equal(selected.reason, 'storage-unavailable');
  assert.equal(readPersistedCardIdentity().id, cardA);
});

const accountRow = (cardId, fields = {}) => ({
  cardId, name: null, hostname: null, address: null, firmwareVersion: null, buildNumber: null,
  projectId: null, projectTitle: null, lastSeenAt: '2026-12-01T10:00:00.000Z', createdAt: '2026-11-01T10:00:00.000Z',
  ...fields,
});

test('account cards join the list as known cards this browser has not seen', t => {
  storageFixture(t);
  const merged = mergeAccountCards([], [
    accountRow(cardA, { name: 'Hall', address: hostA, projectTitle: 'Hallway' }),
    accountRow('not-a-card'),
    accountRow('lw-bad', { address: hostB }),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, cardA);
  assert.equal(merged[0].label, 'Hall');
  assert.equal(merged[0].address, hostA);
  assert.equal(merged[0].projectTitle, 'Hallway');
  assert.equal(merged[0].lastSeenAt, '2026-12-01T10:00:00.000Z');
  assert.equal(merged[0].fromAccount, true);
  assert.equal(merged[0].exactWrites, false);
});

test('account rows never carry a setup, public or URL address into the picker', () => {
  const [record] = accountPickerRecords([accountRow(cardA, { address: '192.168.4.1', hostname: 'http://evil.example' })]);
  assert.equal(record.address, '');
  assert.equal(record.hostname, '');
  assert.equal(accountPickerRecords([accountRow(cardA, { address: '8.8.8.8' })])[0].address, '');
});

test('a card this browser already knows keeps its own record and only borrows what is missing', t => {
  storageFixture(t);
  rememberPickerCard({ id: cardA, name: 'Firmware name', host: hostA, address: hostA, projectTitle: 'Local title' });
  renamePickerCard(cardA, 'My label');
  const merged = mergeAccountCards(readCardPickerRecords(), [
    accountRow(cardA, { name: 'Account name', address: hostB, hostname: 'hall.local', projectTitle: 'Account title' }),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].label, 'My label');
  assert.equal(merged[0].address, hostA);
  assert.equal(merged[0].hostname, 'hall.local');
  assert.equal(merged[0].projectTitle, 'Local title');
  assert.equal(merged[0].fromAccount, undefined);
});

test('account names sync into the label store only where this browser has none', t => {
  storageFixture(t);
  renamePickerCard(cardA, 'Mine', { allowUnrecorded: true });
  syncAccountLabels([
    accountRow(cardA, { name: 'Account A' }),
    accountRow(cardB, { name: 'Account B' }),
    accountRow(cardC, { name: null }),
  ]);
  assert.equal(readPickerLabel(cardA), 'Mine');
  assert.equal(readPickerLabel(cardB), 'Account B');
  assert.equal(readPickerLabel(cardC), '');
});

test('an unrecorded card can only be renamed on request, and forgetting clears record and label', t => {
  storageFixture(t);
  assert.equal(renamePickerCard(cardA, 'x'), false);
  assert.equal(renamePickerCard(cardA, 'x', { allowUnrecorded: true }), true);
  rememberPickerCard({ id: cardB, name: 'B', host: hostB, address: hostB });
  renamePickerCard(cardB, 'Label B');
  assert.equal(forgetPickerCard(cardB), true);
  assert.equal(readPickerLabel(cardB), '');
  assert.deepEqual(readCardPickerRecords().map(card => card.id), []);
});

test('Find cards probes account addresses first and sweeps the subnet they name', async t => {
  storageFixture(t);
  const requests = [];
  const result = await searchPickerCards({
    sweep: true,
    accountCards: [accountRow(cardA, { address: '10.20.30.40', name: 'Hall' })],
    fetchImpl: routeStatuses({ '10.20.30.40': status(cardA), '10.20.30.41': status(cardB) }, requests),
  });
  const hosts = requests.map(({ url }) => new URL(url).hostname);
  assert.equal(hosts[0], '10.20.30.40');
  assert.ok(hosts.includes('10.20.30.41'));
  assert.deepEqual(result.cards.map(card => card.id).sort(), [cardA, cardB]);
  assert.equal(readPersistedCardIdentity(), null);
});

test('switching to an account card still runs the fresh card check and refuses a different card', async t => {
  storageFixture(t);
  const requests = [];
  const [record] = accountPickerRecords([accountRow(cardA, { address: hostA })]);
  const result = await selectPickerCard(record, {
    connect: true,
    fetchImpl: routeStatuses({ [hostA]: status(cardB) }, requests),
  });
  assert.equal(result.ok, false);
  assert.ok(requests.length > 0);
  assert.equal(readPersistedCardIdentity(), null);
});

const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0 Mobile/15E148 Safari/604.1';
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36';

test('direct probing is blocked for Safari and every iPhone browser on https, and not for Chrome', () => {
  assert.equal(directProbingBlocked({ userAgent: SAFARI, protocol: 'https:' }), true);
  assert.equal(directProbingBlocked({ userAgent: IPHONE_CHROME, protocol: 'https:' }), true);
  assert.equal(directProbingBlocked({ userAgent: CHROME, protocol: 'https:' }), false);
  assert.equal(directProbingBlocked({ userAgent: SAFARI, protocol: 'http:' }), false);
});

test('Open this card is offered for account cards when probing is blocked or found nothing', () => {
  const [card] = accountPickerRecords([accountRow(cardA, { address: hostA })]);
  assert.equal(canOpenPickerCard(card, { blocked: true }), true);
  assert.equal(canOpenPickerCard(card, { searchFailed: true }), true);
  assert.equal(canOpenPickerCard(card, {}), false);
  assert.equal(canOpenPickerCard({ ...card, fromAccount: false }, { blocked: true }), false);
  const [nowhere] = accountPickerRecords([accountRow(cardA)]);
  assert.equal(canOpenPickerCard(nowhere, { blocked: true }), false);
});

test('a card opens at its remembered address, else its hostname', () => {
  const [byAddress] = accountPickerRecords([accountRow(cardA, { address: hostA, hostname: 'lightweaver-a123.local' })]);
  assert.equal(pickerCardOpenAddress(byAddress), hostA);
  const [byName] = accountPickerRecords([accountRow(cardA, { hostname: 'lightweaver-a123.local' })]);
  assert.equal(pickerCardOpenAddress(byName), 'lightweaver-a123.local');
});

test('opening a card opens the bridge in the click, then verifies that the right card answered', async () => {
  const [card] = accountPickerRecords([accountRow(cardA, { address: hostA })]);
  const opened = [];
  let verifiedHost = '';
  const started = openPickerCard(card, {
    openBridge: host => { opened.push(host); return {}; },
    bridgeState: () => ({ connected: true, verified: true }),
    verifyIdentity: async host => { verifiedHost = host; return { id: cardA }; },
  });
  // Opened before any await: the popup belongs to the click.
  assert.deepEqual(opened, [hostA]);
  assert.equal(started.ok, true);
  const result = await started.verified;
  assert.equal(result.ok, true);
  assert.equal(verifiedHost, hostA);
});

test('opening refuses a different card, a blocked popup and a bridge that never answers', async () => {
  const [card] = accountPickerRecords([accountRow(cardA, { address: hostA })]);
  const wrong = openPickerCard(card, {
    openBridge: () => ({}),
    bridgeState: () => ({ connected: true, verified: true }),
    verifyIdentity: async () => ({ id: cardB }),
  });
  assert.equal((await wrong.verified).reason, 'wrong-card');
  assert.deepEqual(openPickerCard(card, { openBridge: () => null }), { ok: false, reason: 'popup-blocked' });
  const silent = openPickerCard(card, {
    openBridge: () => ({}),
    bridgeState: () => ({ connected: false, verified: false }),
    sleep: async () => {},
    timeoutMs: 0,
  });
  assert.equal((await silent.verified).reason, 'bridge-timeout');
});
