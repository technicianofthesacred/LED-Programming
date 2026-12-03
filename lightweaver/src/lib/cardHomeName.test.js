import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveCardHomeName, resetCardHomeNameForTests, saveCardHomeName } from './cardHomeName.js';
import { deriveCardSummary } from './cardSummary.js';

const ID = 'lw-b0fe81f61b44';
const store = (values = {}) => ({ getItem: key => values[key] ?? null });
const link = (readiness = {}, extra = {}) => ({
  state: 'connected-direct', host: '192.168.18.70', validatedBootId: 'boot-1',
  card: { id: ID, name: 'Untitled Project' },
  readiness: { cardId: ID, bootId: 'boot-1', capabilities: { cardName: 1 }, ...readiness },
  ...extra,
});

test('an unnamed card is titled by its short id, not by the project', () => {
  resetCardHomeNameForTests();
  const result = deriveCardHomeName({ link: link(), storage: store() });
  assert.equal(result.title, 'Card 1b44');
  assert.equal(result.named, false);
  assert.equal(result.takesName, true);
  assert.equal(result.project, 'Untitled Project');
});

test('the card name wins over a browser label and an account name', () => {
  resetCardHomeNameForTests();
  const storage = store({ [`lw_card_picker_label_v1:${ID}`]: 'Label' });
  assert.equal(deriveCardHomeName({ link: link({ cardName: 'Hallway' }), storage, accountName: 'Acct' }).title, 'Hallway');
  assert.equal(deriveCardHomeName({ link: link(), storage, accountName: 'Acct' }).title, 'Label');
  assert.equal(deriveCardHomeName({ link: link(), storage: store(), accountName: 'Acct' }).title, 'Acct');
});

test('a card without the capability never has its cardName read', () => {
  resetCardHomeNameForTests();
  const result = deriveCardHomeName({ link: link({ capabilities: {}, cardName: 'Hall lotus' }), storage: store() });
  assert.equal(result.title, 'Card 1b44');
  assert.equal(result.takesName, false);
});

test('the project line is empty when the card holds no project', () => {
  resetCardHomeNameForTests();
  const bare = link();
  bare.card.name = 'Lightweaver';
  assert.equal(deriveCardHomeName({ link: bare, storage: store() }).project, '');
});

test('saving writes the card directly and the title follows', async () => {
  resetCardHomeNameForTests();
  const writes = [];
  const result = await saveCardHomeName({
    link: link(), name: '  Hallway ',
    writeDirect: async args => { writes.push(args); return { ok: true, cardName: 'Hallway' }; },
    renameLocal: () => true,
  });
  assert.deepEqual(writes, [{ host: '192.168.18.70', name: 'Hallway' }]);
  assert.equal(result.ok, true);
  assert.equal(deriveCardHomeName({ link: link(), storage: store() }).title, 'Hallway');
});

test('a refused write says so in a sentence and keeps the browser label', async () => {
  resetCardHomeNameForTests();
  const result = await saveCardHomeName({
    link: link(), name: 'Hallway',
    writeDirect: async () => { throw Object.assign(new Error('nope'), { reason: 'refused' }); },
    renameLocal: () => true,
  });
  assert.equal(result.ok, false);
  assert.match(result.failure, /could not take it/);
  assert.equal(deriveCardHomeName({ link: link(), storage: store() }).title, 'Card 1b44');
});

test('a card without the capability saves to this browser and the account only', async () => {
  resetCardHomeNameForTests();
  const old = link({ capabilities: {} });
  const renamed = [];
  const result = await saveCardHomeName({
    link: old, name: 'Hallway',
    writeDirect: async () => { throw new Error('must not write'); },
    renameLocal: (id, label) => { renamed.push([id, label]); return true; },
    cloud: { renameCard: async () => ({ ok: true }) },
  });
  assert.deepEqual(renamed, [[ID, 'Hallway']]);
  assert.equal(result.ok, true);
  assert.equal(result.failure, '');
});

test('the footer summary names the card by its own name', () => {
  assert.equal(deriveCardSummary({ cardId: ID, cardName: 'Hallway', storage: store() }).name, 'Hallway');
  assert.equal(deriveCardSummary({ cardId: ID, storage: store() }).name, 'Card 1b44');
});
