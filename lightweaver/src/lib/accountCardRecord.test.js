import assert from 'node:assert/strict';
import test from 'node:test';

import { accountCardAddress, accountCardFields, accountCardToSave, renamedAccountCard } from './accountCardRecord.js';

const CARD = 'lw-b0fe81f61b44';
const signedIn = { status: 'authenticated', username: 'adrian' };

function linkFixture({ host = '192.168.18.70', readiness = {}, card = {}, ...rest } = {}) {
  return {
    state: 'connected-direct',
    host,
    card: {
      id: CARD, name: 'Hallway', hostname: 'lightweaver-b0fe', address: host, ...card,
    },
    readiness: {
      app: 'Lightweaver', cardId: CARD, firmwareVersion: '1.2.20', buildId: 'abc123', buildNumber: 1900,
      bootId: 'boot-1', projectId: 'lwproj-hall', ...readiness,
    },
    expectedCard: { id: CARD },
    cardBlank: false,
    handoffCorrelation: null,
    ...rest,
  };
}

test('a connected, signed-in card produces the row to save', () => {
  const result = accountCardToSave({ link: linkFixture(), session: signedIn });
  assert.equal(result.cardId, CARD);
  assert.equal(result.bootId, 'boot-1');
  assert.deepEqual(result.fields, {
    name: null,
    hostname: 'lightweaver-b0fe',
    address: '192.168.18.70',
    firmwareVersion: '1.2.20',
    buildNumber: 1900,
    projectId: 'lwproj-hall',
    projectTitle: 'Hallway',
  });
});

test('nothing is saved when signed out, disconnected, mid-handoff or unverified', () => {
  const link = linkFixture();
  assert.equal(accountCardToSave({ link, session: { status: 'unauthenticated' } }), null);
  assert.equal(accountCardToSave({ link, session: { status: 'loading' } }), null);
  assert.equal(accountCardToSave({ link: { ...link, state: 'reconnecting' }, session: signedIn }), null);
  assert.equal(accountCardToSave({ link: { ...link, handoffCorrelation: { id: 'x' } }, session: signedIn }), null);
  assert.equal(accountCardToSave({ link: { ...link, readiness: { ...link.readiness, cardId: 'lw-aaaaaaaaaaaa' } }, session: signedIn }), null);
  assert.equal(accountCardToSave({ link: { ...link, readiness: { ...link.readiness, bootId: '' } }, session: signedIn }), null);
  assert.equal(accountCardToSave({ link: { ...link, readiness: { ...link.readiness, buildId: '' } }, session: signedIn }), null);
  assert.equal(accountCardToSave({ link: { ...link, expectedCard: { id: 'lw-aaaaaaaaaaaa' } }, session: signedIn }), null);
  assert.equal(accountCardToSave({ link: null, session: signedIn }), null);
});

test('the setup network address is never recorded', () => {
  assert.equal(accountCardToSave({ link: linkFixture({ host: '192.168.4.1', card: { address: '192.168.4.1' } }), session: signedIn }), null);
  assert.equal(accountCardToSave({ link: linkFixture({ host: 'lightweaver.local' }), session: signedIn }), null);
  assert.equal(accountCardAddress(linkFixture({ host: '192.168.4.1' })), '');
});

test('a settled station join in the card report wins over the host that was reached', () => {
  const link = linkFixture({
    host: 'lightweaver.local',
    readiness: { wifi: { transport: 'station', transition: 'station', transitionPending: false, ip: '192.168.18.71' } },
  });
  assert.equal(accountCardAddress(link), '192.168.18.71');
  const pending = linkFixture({
    host: '192.168.18.70',
    readiness: { wifi: { transport: 'station', transition: 'station', transitionPending: true, ip: '192.168.18.99' } },
  });
  assert.equal(accountCardAddress(pending), '192.168.18.70');
  const setup = linkFixture({
    host: '192.168.4.1',
    readiness: { wifi: { transport: 'ap', transition: 'ap', transitionPending: false, ip: '192.168.4.1' } },
  });
  assert.equal(accountCardAddress(setup), '');
});

test('saves once per boot and again only when a recorded field changes', () => {
  const link = linkFixture();
  const first = accountCardToSave({ link, session: signedIn });
  assert.equal(accountCardToSave({ previous: first, link, session: signedIn }), null);
  assert.equal(accountCardToSave({ previous: first, link: { ...link, host: '192.168.18.70' }, session: signedIn }), null);

  const rebooted = linkFixture({ readiness: { bootId: 'boot-2' } });
  assert.equal(accountCardToSave({ previous: first, link: rebooted, session: signedIn }).bootId, 'boot-2');

  const moved = linkFixture({ host: '192.168.18.80', card: { address: '192.168.18.80' } });
  assert.equal(accountCardToSave({ previous: first, link: moved, session: signedIn }).fields.address, '192.168.18.80');

  const updated = linkFixture({ readiness: { buildNumber: 1901 } });
  assert.equal(accountCardToSave({ previous: first, link: updated, session: signedIn }).fields.buildNumber, 1901);

  const otherProject = linkFixture({ readiness: { projectId: 'lwproj-new' } });
  assert.equal(accountCardToSave({ previous: first, link: otherProject, session: signedIn }).fields.projectId, 'lwproj-new');

  const labelled = accountCardToSave({ previous: first, link, session: signedIn, label: 'Hall' });
  assert.equal(labelled.fields.name, 'Hall');
});

test('the firmware name is the project name and is never recorded as the card name', () => {
  const result = accountCardToSave({ link: linkFixture(), session: signedIn, accountName: 'Front hall' });
  assert.equal(result.fields.name, 'Front hall');
  assert.equal(result.fields.projectTitle, 'Hallway');
  const own = accountCardToSave({ link: linkFixture(), session: signedIn, label: 'Mine', accountName: 'Front hall' });
  assert.equal(own.fields.name, 'Mine');
  const blank = accountCardToSave({
    link: linkFixture({ cardBlank: true, card: { name: 'Lightweaver' }, readiness: { projectId: '' } }),
    session: signedIn,
  });
  assert.equal(blank.fields.projectId, null);
  assert.equal(blank.fields.projectTitle, null);
});

test('fields are trimmed to what the server accepts', () => {
  assert.deepEqual(accountCardFields({
    name: '  ', hostname: 'http://x', address: '8.8.8.8', firmwareVersion: 'bad version', buildNumber: 0,
    projectId: 'bad id', projectTitle: '',
  }), {
    name: null, hostname: null, address: null, firmwareVersion: null, buildNumber: null, projectId: null, projectTitle: null,
  });
  assert.equal(accountCardFields({ hostname: 'Lightweaver-B0FE.local' }).hostname, 'lightweaver-b0fe.local');
  assert.equal(accountCardFields({ address: '192.168.4.1' }).address, null);
});

test('renaming keeps what the account already holds about the card', () => {
  const existing = {
    cardId: CARD, name: 'Old', address: '192.168.18.70', hostname: null, firmwareVersion: '1.2.20',
    buildNumber: 1900, projectId: 'p1', projectTitle: 'Hallway',
  };
  assert.deepEqual(renamedAccountCard(existing, { id: CARD, address: '192.168.18.99' }, 'New'), {
    name: 'New', hostname: null, address: '192.168.18.70', firmwareVersion: '1.2.20',
    buildNumber: 1900, projectId: 'p1', projectTitle: 'Hallway',
  });
  assert.equal(renamedAccountCard(null, { id: CARD, address: '192.168.18.99', projectTitle: 'T' }, '').address, '192.168.18.99');
  assert.equal(renamedAccountCard(existing, { id: CARD }, '').name, null);
});
