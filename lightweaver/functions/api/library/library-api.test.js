import assert from 'node:assert/strict';
import test from 'node:test';

import { handleAccountPagesRequest } from '../account/[[path]].js';
import {
  LIBRARY_BACKUP_FORMAT,
  LIBRARY_BACKUP_VERSION,
} from './_shared/backup.js';
import {
  createAccountStore,
  createMemoryAccountRepository,
} from './_shared/accountStore.js';
import { createMemoryLibraryStore } from './_shared/memoryStore.js';
import { handleLibraryRequest } from './_shared/router.js';
import {
  FIRMWARE_UPDATE_GRANT_ALGORITHM,
  createFirmwareUpdateGrantIssuer,
  validateFirmwareUpdateGrantPayload,
} from './_shared/firmwareUpdateGrant.js';
import {
  validateMasterBackup,
  validatePortableProject,
} from './_shared/validation.js';

const MAX_BYTES = 1024 * 1024;

function createAccountFixture() {
  const repository = createMemoryAccountRepository();
  const accountStore = createAccountStore(repository, {
    passwordIterations: 1,
    now: () => '2026-08-01T00:00:00.000Z',
  });
  return { accountStore, repository };
}

async function callAccount(accountStore, path, {
  method = 'GET',
  body,
  cookie,
  contentType = body === undefined ? null : 'application/json',
  contentLength,
  origin = 'https://led.mandalacodes.com',
  rawBody,
} = {}) {
  const headers = new Headers();
  if (origin !== null) headers.set('origin', origin);
  if (cookie) headers.set('cookie', cookie);
  if (contentType) headers.set('content-type', contentType);
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  const requestBody = rawBody === undefined
    ? body === undefined ? undefined : JSON.stringify(body)
    : rawBody;
  const requestOptions = {
    method,
    headers,
    body: requestBody,
  };
  if (requestBody instanceof ReadableStream) requestOptions.duplex = 'half';
  const response = await handleAccountPagesRequest({
    request: new Request(`https://led.mandalacodes.com/api/account${path}`, requestOptions),
    env: {},
    params: {},
  }, { accountStore });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { response, payload: await response.json() };
}

function cookiePair(response) {
  return response.headers.get('set-cookie').split(';', 1)[0];
}

test('account login verifies credentials and issues a strict host-only session cookie', async () => {
  const { accountStore } = createAccountFixture();
  await accountStore.createAccount({
    username: 'workshop',
    displayName: 'Workshop',
    role: 'worker',
    temporaryPassword: 'temporary-passphrase',
  });

  const { response, payload } = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: 'workshop', password: 'temporary-passphrase' },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(payload.session, {
    username: 'workshop',
    displayName: 'Workshop',
    role: 'worker',
    mustChangePassword: true,
  });
  assert.match(
    response.headers.get('set-cookie'),
    /^__Host-lightweaver_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=7776000$/,
  );
});

test('account login keeps credential failures generic and requires exact same-origin JSON', async () => {
  const { accountStore } = createAccountFixture();
  await accountStore.createAccount({
    username: 'workshop',
    displayName: 'Workshop',
    role: 'worker',
    temporaryPassword: 'temporary-passphrase',
  });

  const unknown = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: 'missing', password: 'wrong-passphrase' },
  });
  const incorrect = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: 'workshop', password: 'wrong-passphrase' },
  });
  assert.equal(unknown.response.status, 401);
  assert.deepEqual(unknown.payload, incorrect.payload);

  for (const origin of [null, 'https://evil.example', 'https://led.mandalacodes.com:443']) {
    const denied = await callAccount(accountStore, '/login', {
      method: 'POST',
      body: { username: 'workshop', password: 'temporary-passphrase' },
      origin,
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.payload.error.code, 'invalid_origin');
  }

  const wrongType = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: 'workshop', password: 'temporary-passphrase' },
    contentType: 'text/plain',
  });
  assert.equal(wrongType.response.status, 415);
  assert.equal(wrongType.payload.error.code, 'invalid_request');
});

test('account login rejects declared and actual oversized JSON before credential work', async () => {
  let loginCalls = 0;
  const accountStore = {
    async verifyLogin() {
      loginCalls += 1;
      throw new Error('credential work must not run');
    },
  };
  const declared = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: 'workshop', password: 'temporary-passphrase' },
    contentLength: 8 * 1024 + 1,
  });
  assert.equal(declared.response.status, 413);
  assert.equal(declared.payload.error.code, 'payload_too_large');

  const actual = await callAccount(accountStore, '/login', {
    method: 'POST',
    rawBody: JSON.stringify({
      username: 'workshop',
      password: 'x'.repeat(8 * 1024),
    }),
    contentType: 'application/json',
  });
  assert.equal(actual.response.status, 413);
  assert.equal(actual.payload.error.code, 'payload_too_large');
  assert.equal(loginCalls, 0);
});

test('account login cancels an oversized stream without pulling later chunks', async () => {
  const chunkSizes = [4 * 1024, 4 * 1024, 1, 1024];
  let pulls = 0;
  let cancellations = 0;
  let loginCalls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(chunkSizes[pulls]));
      pulls += 1;
      if (pulls === chunkSizes.length) controller.close();
    },
    cancel() {
      cancellations += 1;
    },
  }, { highWaterMark: 0 });
  const accountStore = {
    async verifyLogin() {
      loginCalls += 1;
      throw new Error('credential work must not run');
    },
  };

  const denied = await callAccount(accountStore, '/login', {
    method: 'POST',
    rawBody: stream,
    contentType: 'application/json',
  });

  assert.equal(denied.response.status, 413);
  assert.equal(denied.payload.error.code, 'payload_too_large');
  assert.equal(pulls, 3);
  assert.equal(cancellations, 1);
  assert.equal(loginCalls, 0);
});

test('account login rejects overlong credentials before credential work', async () => {
  let loginCalls = 0;
  const accountStore = {
    async verifyLogin() {
      loginCalls += 1;
      throw new Error('credential work must not run');
    },
  };

  for (const body of [
    { username: 'u'.repeat(65), password: 'temporary-passphrase' },
    { username: 'workshop', password: 'p'.repeat(257) },
  ]) {
    const denied = await callAccount(accountStore, '/login', { method: 'POST', body });
    assert.equal(denied.response.status, 400);
    assert.equal(denied.payload.error.code, 'invalid_request');
  }
  assert.equal(loginCalls, 0);
});

test('account session, password change, and logout rotate then revoke the cookie session', async () => {
  const { accountStore } = createAccountFixture();
  await accountStore.createAccount({
    username: 'workshop',
    displayName: 'Workshop',
    role: 'worker',
    temporaryPassword: 'temporary-passphrase',
  });
  const login = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: 'workshop', password: 'temporary-passphrase' },
  });
  const initialCookie = cookiePair(login.response);

  for (const path of ['/password', '/logout']) {
    const denied = await callAccount(accountStore, path, {
      method: 'POST',
      cookie: initialCookie,
      body: path === '/password' ? { password: 'personal-passphrase-456' } : {},
      origin: null,
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.payload.error.code, 'invalid_origin');
  }

  const forced = await callAccount(accountStore, '/session', { cookie: initialCookie });
  assert.equal(forced.response.status, 200);
  assert.deepEqual(forced.payload.session, {
    username: 'workshop',
    displayName: 'Workshop',
    role: 'worker',
    mustChangePassword: true,
  });

  const changed = await callAccount(accountStore, '/password', {
    method: 'POST',
    cookie: initialCookie,
    body: { password: 'personal-passphrase-456' },
  });
  assert.equal(changed.response.status, 200);
  assert.equal(changed.payload.session.mustChangePassword, false);
  const replacementCookie = cookiePair(changed.response);
  assert.notEqual(replacementCookie, initialCookie);
  assert.equal((await callAccount(accountStore, '/session', {
    cookie: initialCookie,
  })).response.status, 401);
  assert.equal((await callAccount(accountStore, '/session', {
    cookie: replacementCookie,
  })).payload.session.mustChangePassword, false);

  const loggedOut = await callAccount(accountStore, '/logout', {
    method: 'POST',
    cookie: replacementCookie,
    body: {},
  });
  assert.equal(loggedOut.response.status, 200);
  assert.deepEqual(loggedOut.payload, { loggedOut: true });
  assert.equal(
    loggedOut.response.headers.get('set-cookie'),
    '__Host-lightweaver_session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0',
  );
  assert.equal((await callAccount(accountStore, '/session', {
    cookie: replacementCookie,
  })).response.status, 401);
});

test('account password route does not replace an owner reset raced after session authentication', async () => {
  const { accountStore, repository } = createAccountFixture();
  const worker = await accountStore.createAccount({
    username: 'workshop',
    displayName: 'Workshop',
    role: 'worker',
    temporaryPassword: 'temporary-passphrase',
  });
  const login = await callAccount(accountStore, '/login', {
    method: 'POST',
    body: { username: worker.username, password: 'temporary-passphrase' },
  });
  const initialCookie = cookiePair(login.response);
  let resetInjected = false;
  const racingStore = {
    ...accountStore,
    async changePassword(values) {
      if (!resetInjected) {
        resetInjected = true;
        await accountStore.resetPassword({
          id: worker.id,
          temporaryPassword: 'replacement-passphrase',
        });
      }
      return accountStore.changePassword(values);
    },
  };

  const raced = await callAccount(racingStore, '/password', {
    method: 'POST',
    cookie: initialCookie,
    body: { password: 'personal-passphrase-456' },
  });
  assert.equal(raced.response.status, 409);
  assert.equal(raced.payload.error.code, 'session_state_changed');
  assert.equal(raced.response.headers.get('set-cookie'), null);
  assert.equal((await accountStore.verifyLogin({
    username: worker.username,
    password: 'replacement-passphrase',
  })).identity.accountId, worker.id);
  await assert.rejects(accountStore.verifyLogin({
    username: worker.username,
    password: 'personal-passphrase-456',
  }), { code: 'invalid_credentials' });
  assert.equal(repository.snapshot().sessions.some(row => !row.revoked_at), false);
});

function portableProject({ id = 'lwproj-contract', name = 'Contract Project', brightness = 1 } = {}) {
  return {
    version: 3,
    id,
    name,
    layout: {
      strips: [],
      starterPending: false,
      viewBox: '0 0 640 400',
    },
    pattern: {
      activePatternId: 'aurora',
      masterBrightness: brightness,
    },
    show: {},
    live: {},
    devices: {},
  };
}

async function call(store, {
  role = 'worker',
  email = 'worker@example.test',
  identity,
  method = 'GET',
  path = '/projects',
  body,
  origin = 'https://led.mandalacodes.com',
  requestId = crypto.randomUUID(),
  maxBytes = MAX_BYTES,
  maxBackupBytes,
  accountStore,
  firmwareUpdateGrantIssuer,
} = {}) {
  const hasBody = body !== undefined;
  const headers = new Headers({ 'x-lightweaver-request': requestId });
  if (hasBody) headers.set('content-type', 'application/json');
  if (origin !== null) headers.set('origin', origin);
  const response = await handleLibraryRequest({
    request: new Request(`https://led.mandalacodes.com/api/library${path}`, {
      method,
      headers,
      body: hasBody ? JSON.stringify(body) : undefined,
    }),
    identity: identity === undefined
      ? role ? { email, role, subject: `${role}-subject` } : null
      : identity,
    store,
    accountStore,
    firmwareUpdateGrantIssuer,
    maxBytes,
    maxBackupBytes,
  });
  const payload = (response.headers.get('content-type') || '').startsWith('application/json')
    ? await response.json()
    : null;
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { response, payload };
}

const firmwareUpdateGrantPayload = JSON.stringify({
  schemaVersion: 1,
  scope: 'firmware-update',
  cardId: 'lw-b0fe81f61b44',
  bootId: 'boot-12345678-b0fe81f61b44',
  challenge: 'A'.repeat(43),
  studioOrigin: 'https://led.mandalacodes.com',
  cardHost: '192.168.18.70',
  networkIdentity: 'station:192.168.18.70:lightweaver:7',
  ownerSessionId: 'owner-session-1',
  operationGeneration: 8,
  expectedProjectHead: 'a'.repeat(64),
  releaseBuildId: 'b'.repeat(40),
  ticketSha256: 'c'.repeat(64),
});

async function updateGrantKeyFixture() {
  const keys = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const privateBytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
  const publicKeySpki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));
  const base64 = Buffer.from(privateBytes).toString('base64').match(/.{1,64}/g).join('\n');
  return {
    privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----`,
    publicKey: keys.publicKey,
    publicKeySpki,
  };
}

function decodeBase64Url(value) {
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

async function activeNativeIdentity(accountStore, account, password) {
  const authenticated = await accountStore.verifyLogin({
    username: account.username,
    password: 'temporary-passphrase',
  });
  const changed = await accountStore.changePassword({
    accountId: account.id,
    newPassword: password,
    expectedGeneration: authenticated.observedGeneration,
  });
  return {
    accountId: changed.account.id,
    username: changed.account.username,
    displayName: changed.account.displayName,
    role: changed.account.role,
    mustChangePassword: changed.account.mustChangePassword,
    subject: `account:${changed.account.id}`,
  };
}

async function createNativeLibraryFixture() {
  const { accountStore } = createAccountFixture();
  const accounts = {};
  const identities = {};
  for (const [username, role] of [
    ['owner', 'owner'],
    ['customer-one', 'customer'],
    ['customer-two', 'customer'],
  ]) {
    accounts[username] = await accountStore.createAccount({
      username,
      displayName: username === 'owner' ? 'Sensitive Owner Label' : username.replace('-', ' '),
      role,
      temporaryPassword: 'temporary-passphrase',
    });
    identities[username] = await activeNativeIdentity(
      accountStore,
      accounts[username],
      `${username}-personal-passphrase`,
    );
  }
  return { accountStore, accounts, identities };
}

test('forced-change native sessions can inspect session but cannot use the library', async () => {
  const { accountStore } = createAccountFixture();
  const owner = await accountStore.createAccount({
    username: 'owner',
    displayName: 'Studio Owner',
    role: 'owner',
    temporaryPassword: 'temporary-passphrase',
  });
  const identity = {
    accountId: owner.id,
    username: owner.username,
    displayName: owner.displayName,
    role: owner.role,
    mustChangePassword: true,
    subject: `account:${owner.id}`,
  };

  const session = await call(createMemoryLibraryStore(), {
    identity,
    path: '/session',
    accountStore,
  });
  assert.equal(session.response.status, 200);
  assert.deepEqual(session.payload.session, {
    username: 'owner',
    displayName: 'Studio Owner',
    role: 'owner',
    mustChangePassword: true,
  });

  for (const path of ['/login', '/projects', '/accounts']) {
    const denied = await call(createMemoryLibraryStore(), { identity, path, accountStore });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.payload.error.code, 'password_change_required');
  }
});

test('native library mutations use the display name and username as the audit label', async () => {
  const { accountStore } = createAccountFixture();
  const workerAccount = await accountStore.createAccount({
    username: 'workshop',
    displayName: 'Workshop Team',
    role: 'worker',
    temporaryPassword: 'temporary-passphrase',
  });
  const worker = await activeNativeIdentity(
    accountStore,
    workerAccount,
    'personal-passphrase-456',
  );
  const created = await call(createMemoryLibraryStore(), {
    identity: worker,
    accountStore,
    method: 'POST',
    path: '/projects',
    body: { title: 'Native audit', project: portableProject({ id: 'native-audit' }) },
  });

  assert.equal(created.response.status, 201);
  assert.equal(created.payload.project.createdBy, 'Workshop Team (workshop)');
});

test('owner account administration creates, lists, resets, disables, and changes roles without secrets', async () => {
  const { accountStore, repository } = createAccountFixture();
  const ownerAccount = await accountStore.createAccount({
    username: 'owner',
    displayName: 'Studio Owner',
    role: 'owner',
    temporaryPassword: 'temporary-passphrase',
  });
  const owner = await activeNativeIdentity(accountStore, ownerAccount, 'owner-passphrase-456');

  const selfReset = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: `/accounts/${ownerAccount.id}/reset`,
    body: { temporaryPassword: 'replacement-owner-passphrase' },
  });
  assert.equal(selfReset.response.status, 409);
  assert.equal(selfReset.payload.error.code, 'use_change_password');

  const wrongOrigin = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: '/accounts',
    origin: 'https://evil.example',
    body: {
      username: 'blocked',
      displayName: 'Blocked',
      role: 'worker',
      temporaryPassword: 'temporary-passphrase',
    },
  });
  assert.equal(wrongOrigin.response.status, 403);
  assert.equal(wrongOrigin.payload.error.code, 'invalid_origin');

  const created = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: '/accounts',
    body: {
      username: 'workshop',
      displayName: 'Workshop',
      role: 'worker',
      temporaryPassword: 'temporary-passphrase',
    },
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.payload.account.mustChangePassword, true);
  assert.doesNotMatch(JSON.stringify(created.payload), /temporary-passphrase|password_hash|passwordHash/i);
  const workerId = created.payload.account.id;

  const workerLogin = await accountStore.verifyLogin({
    username: 'workshop',
    password: 'temporary-passphrase',
  });
  const workerSession = await accountStore.createSession(workerId, {
    expectedGeneration: workerLogin.observedGeneration,
  });

  const roleChanged = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: `/accounts/${workerId}/role`,
    body: { role: 'customer' },
  });
  assert.equal(roleChanged.response.status, 200);
  assert.equal(roleChanged.payload.account.role, 'customer');
  assert.equal(await accountStore.authenticateSession(workerSession.token), null);

  const reset = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: `/accounts/${workerId}/reset`,
    body: { temporaryPassword: 'replacement-passphrase' },
  });
  assert.equal(reset.response.status, 200);
  assert.equal(reset.payload.account.mustChangePassword, true);

  const secondOwner = await accountStore.createAccount({
    username: 'second-owner',
    displayName: 'Second Owner',
    role: 'owner',
    temporaryPassword: 'second-owner-temporary',
  });
  const secondOwnerLogin = await accountStore.verifyLogin({
    username: secondOwner.username,
    password: 'second-owner-temporary',
  });
  const secondOwnerSession = await accountStore.createSession(secondOwner.id, {
    expectedGeneration: secondOwnerLogin.observedGeneration,
  });
  const otherOwnerReset = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: `/accounts/${secondOwner.id}/reset`,
    body: { temporaryPassword: 'second-owner-replacement' },
  });
  assert.equal(otherOwnerReset.response.status, 200);
  assert.equal(otherOwnerReset.payload.account.mustChangePassword, true);
  assert.equal(await accountStore.authenticateSession(secondOwnerSession.token), null);

  const disabled = await call(null, {
    identity: owner,
    accountStore,
    method: 'POST',
    path: `/accounts/${workerId}/status`,
    body: { status: 'disabled' },
  });
  assert.equal(disabled.response.status, 200);
  assert.equal(disabled.payload.account.status, 'disabled');

  const listed = await call(null, {
    identity: owner,
    accountStore,
    path: '/accounts',
  });
  assert.equal(listed.response.status, 200);
  assert.deepEqual(
    listed.payload.accounts.map(account => account.username).sort(),
    ['owner', 'second-owner', 'workshop'],
  );
  for (const account of listed.payload.accounts) {
    assert.deepEqual(Object.keys(account).sort(), [
      'createdAt',
      'displayName',
      'id',
      'mustChangePassword',
      'role',
      'status',
      'updatedAt',
      'username',
    ]);
  }
  assert.equal(repository.snapshot().accounts.length, 3);
});

test('workers and customers receive forbidden for every owner account administration route', async () => {
  const { accountStore } = createAccountFixture();
  const identities = ['worker', 'customer'].map(role => ({
    accountId: `${role}-id`,
    username: role,
    displayName: role === 'worker' ? 'Workshop' : 'Customer',
    role,
    mustChangePassword: false,
    subject: `account:${role}-id`,
  }));
  const routes = [
    ['GET', '/accounts', undefined],
    ['POST', '/accounts', {
      username: 'someone', displayName: 'Someone', role: 'worker', temporaryPassword: 'temporary-passphrase',
    }],
    ['POST', '/accounts/account-id/reset', { temporaryPassword: 'replacement-passphrase' }],
    ['POST', '/accounts/account-id/status', { status: 'disabled' }],
    ['POST', '/accounts/account-id/role', { role: 'owner' }],
  ];

  for (const identity of identities) {
    for (const [method, path, body] of routes) {
      const denied = await call(null, { identity, accountStore, method, path, body });
      assert.equal(denied.response.status, 403, `${identity.role} ${method} ${path}`);
      assert.equal(denied.payload.error.code, 'forbidden');
    }
  }
});

test('bootstrap creates exactly one first owner from verified Access owner identity', async () => {
  const accessOwner = {
    email: 'owner@example.test',
    role: 'owner',
    subject: 'access-owner',
  };
  const body = {
    username: 'owner',
    displayName: 'Studio Owner',
    temporaryPassword: 'temporary-passphrase',
  };
  const firstFixture = createAccountFixture();
  const created = await call(null, {
    identity: accessOwner,
    accountStore: firstFixture.accountStore,
    method: 'POST',
    path: '/accounts/bootstrap',
    body,
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.payload.account.role, 'owner');
  assert.equal(created.payload.account.mustChangePassword, true);

  const repeated = await call(null, {
    identity: accessOwner,
    accountStore: firstFixture.accountStore,
    method: 'POST',
    path: '/accounts/bootstrap',
    body: { ...body, username: 'other-owner' },
  });
  assert.equal(repeated.response.status, 409);
  assert.equal(repeated.payload.error.code, 'bootstrap_already_completed');
  assert.equal(firstFixture.repository.snapshot().accounts.length, 1);

  const deniedIdentities = [
    null,
    { email: 'worker@example.test', role: 'worker', subject: 'access-worker' },
    {
      accountId: 'native-owner',
      username: 'native-owner',
      displayName: 'Native Owner',
      role: 'owner',
      mustChangePassword: false,
      subject: 'account:native-owner',
    },
  ];
  for (const identity of deniedIdentities) {
    const fixture = createAccountFixture();
    const denied = await call(null, {
      identity,
      role: null,
      accountStore: fixture.accountStore,
      method: 'POST',
      path: '/accounts/bootstrap',
      body,
    });
    assert.equal(denied.response.status, identity ? 403 : 401);
    assert.equal(fixture.repository.snapshot().accounts.length, 0);
  }
});

async function createRemoteProject(store, overrides = {}) {
  const result = await call(store, {
    method: 'POST',
    path: '/projects',
    body: {
      title: overrides.title || 'Cloud Mandala',
      project: overrides.project || portableProject(),
    },
  });
  assert.equal(result.response.status, 201);
  return result.payload.project;
}

test('rejects unauthenticated requests with a bounded content-free error', async () => {
  const { response, payload } = await call(createMemoryLibraryStore(), {
    role: null,
    path: '/projects/not-secret',
  });

  assert.equal(response.status, 401);
  assert.deepEqual(Object.keys(payload), ['error']);
  assert.equal(payload.error.code, 'unauthenticated');
  assert.equal(typeof payload.error.requestId, 'string');
  assert.doesNotMatch(JSON.stringify(payload), /not-secret|layout|pattern/i);
});

test('returns the authenticated owner or worker session', async () => {
  const worker = await call(createMemoryLibraryStore(), { path: '/session' });
  const owner = await call(createMemoryLibraryStore(), {
    role: 'owner',
    email: 'owner@example.test',
    path: '/session',
  });

  assert.equal(worker.response.status, 200);
  assert.deepEqual(worker.payload.session, {
    email: 'worker@example.test',
    role: 'worker',
  });
  assert.deepEqual(owner.payload.session, {
    email: 'owner@example.test',
    role: 'owner',
  });
});

test('authenticated owner can request an exact firmware update grant without a library store', async () => {
  const calls = [];
  const firmwareUpdateGrantIssuer = async value => {
    calls.push(value);
    return {
      grantPayload: value,
      signature: 'signed-payload',
      algorithm: 'ECDSA_P256_SHA256_P1363',
    };
  };
  const result = await call(null, {
    role: 'owner',
    method: 'POST',
    path: '/firmware-update-grant',
    body: { grantPayload: firmwareUpdateGrantPayload },
    firmwareUpdateGrantIssuer,
  });

  assert.equal(result.response.status, 200);
  assert.deepEqual(calls, [firmwareUpdateGrantPayload]);
  assert.deepEqual(result.payload, {
    grantPayload: firmwareUpdateGrantPayload,
    signature: 'signed-payload',
    algorithm: 'ECDSA_P256_SHA256_P1363',
  });
});

test('firmware update grant route requires owner, POST, and exact same origin', async () => {
  let calls = 0;
  const firmwareUpdateGrantIssuer = async () => {
    calls += 1;
    throw new Error('must not sign');
  };
  const cases = [
    { role: 'worker', method: 'POST', origin: 'https://led.mandalacodes.com', status: 403, code: 'forbidden' },
    { role: 'owner', method: 'GET', origin: 'https://led.mandalacodes.com', status: 405, code: 'method_not_allowed' },
    { role: 'owner', method: 'POST', origin: null, status: 403, code: 'invalid_origin' },
    { role: 'owner', method: 'POST', origin: 'https://evil.example', status: 403, code: 'invalid_origin' },
  ];

  for (const entry of cases) {
    const result = await call(null, {
      ...entry,
      path: '/firmware-update-grant',
      body: entry.method === 'POST' ? { grantPayload: firmwareUpdateGrantPayload } : undefined,
      firmwareUpdateGrantIssuer,
    });
    assert.equal(result.response.status, entry.status);
    assert.equal(result.payload.error.code, entry.code);
  }
  assert.equal(calls, 0);
});

test('firmware update grant issuer signs the exact validated payload with a dedicated matching P-256 key', async () => {
  const { privateKeyPem, publicKey, publicKeySpki } = await updateGrantKeyFixture();
  const issuer = createFirmwareUpdateGrantIssuer({
    LIGHTWEAVER_UPDATE_GRANT_PRIVATE_KEY: privateKeyPem,
  }, { verificationPublicKeySpki: publicKeySpki });

  const result = await issuer(firmwareUpdateGrantPayload, {
    studioOrigin: 'https://led.mandalacodes.com',
  });

  assert.equal(result.grantPayload, firmwareUpdateGrantPayload);
  assert.equal(result.algorithm, FIRMWARE_UPDATE_GRANT_ALGORITHM);
  const signature = decodeBase64Url(result.signature);
  assert.equal(signature.byteLength, 64);
  assert.equal(await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    signature,
    new TextEncoder().encode(firmwareUpdateGrantPayload),
  ), true);
  assert.equal(await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    signature,
    new TextEncoder().encode(`${firmwareUpdateGrantPayload} `),
  ), false);
});

test('firmware update grant validation rejects ambiguous JSON and every unsupported binding', () => {
  assert.equal(validateFirmwareUpdateGrantPayload(firmwareUpdateGrantPayload).cardId, 'lw-b0fe81f61b44');
  const parsed = JSON.parse(firmwareUpdateGrantPayload);
  const invalidPayloads = [
    ` ${firmwareUpdateGrantPayload}`,
    firmwareUpdateGrantPayload.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    JSON.stringify({ ...parsed, unexpected: true }),
    JSON.stringify({ ...parsed, schemaVersion: 2 }),
    JSON.stringify({ ...parsed, scope: 'project-write' }),
    JSON.stringify({ ...parsed, cardId: 'lw-not-a-card' }),
    JSON.stringify({ ...parsed, bootId: '' }),
    JSON.stringify({ ...parsed, challenge: 'short' }),
    JSON.stringify({ ...parsed, studioOrigin: 'https://evil.example' }),
    JSON.stringify({ ...parsed, cardHost: 'https://192.168.18.70/path' }),
    JSON.stringify({ ...parsed, networkIdentity: '' }),
    JSON.stringify({ ...parsed, ownerSessionId: '' }),
    JSON.stringify({ ...parsed, operationGeneration: 0 }),
    JSON.stringify({ ...parsed, expectedProjectHead: 'not-a-head' }),
    JSON.stringify({ ...parsed, releaseBuildId: 'b'.repeat(39) }),
    JSON.stringify({ ...parsed, ticketSha256: 'c'.repeat(63) }),
  ];
  for (const payload of invalidPayloads) {
    assert.throws(
      () => validateFirmwareUpdateGrantPayload(payload, {
        studioOrigin: 'https://led.mandalacodes.com',
      }),
      /firmware update grant/i,
      payload,
    );
  }
});

test('missing or malformed update-grant key fails only the grant route', async () => {
  for (const value of [undefined, 'not a PKCS8 key']) {
    const firmwareUpdateGrantIssuer = createFirmwareUpdateGrantIssuer({
      LIGHTWEAVER_UPDATE_GRANT_PRIVATE_KEY: value,
    });
    const denied = await call(null, {
      role: 'owner',
      method: 'POST',
      path: '/firmware-update-grant',
      body: { grantPayload: firmwareUpdateGrantPayload },
      firmwareUpdateGrantIssuer,
    });
    assert.equal(denied.response.status, 503);
    assert.equal(denied.payload.error.code, 'update_grant_unavailable');
    assert.doesNotMatch(JSON.stringify(denied.payload), /PKCS8|private|key/i);
  }

  const normal = await call(createMemoryLibraryStore(), { path: '/projects' });
  assert.equal(normal.response.status, 200);
});

test('a valid private key that does not match the firmware-pinned public key fails closed', async () => {
  const signing = await updateGrantKeyFixture();
  const firmware = await updateGrantKeyFixture();
  const issuer = createFirmwareUpdateGrantIssuer({
    LIGHTWEAVER_UPDATE_GRANT_PRIVATE_KEY: signing.privateKeyPem,
  }, { verificationPublicKeySpki: firmware.publicKeySpki });
  await assert.rejects(
    issuer(firmwareUpdateGrantPayload, { studioOrigin: 'https://led.mandalacodes.com' }),
    error => error?.code === 'update_grant_unavailable' && error?.status === 503,
  );
});

test('firmware update grant route binds the signed payload to its exact request origin', async () => {
  const { privateKeyPem, publicKeySpki } = await updateGrantKeyFixture();
  const firmwareUpdateGrantIssuer = createFirmwareUpdateGrantIssuer({
    LIGHTWEAVER_UPDATE_GRANT_PRIVATE_KEY: privateKeyPem,
  }, { verificationPublicKeySpki: publicKeySpki });
  const mismatchedPayload = JSON.stringify({
    ...JSON.parse(firmwareUpdateGrantPayload),
    studioOrigin: 'https://studio.example',
  });

  const denied = await call(null, {
    role: 'owner',
    method: 'POST',
    path: '/firmware-update-grant',
    body: { grantPayload: mismatchedPayload },
    firmwareUpdateGrantIssuer,
  });

  assert.equal(denied.response.status, 400);
  assert.equal(denied.payload.error.code, 'invalid_request');
  assert.doesNotMatch(JSON.stringify(denied.payload), /studio\.example/);
});

test('firmware update grant route rejects unauthenticated callers and wrapper ambiguity', async () => {
  const issuer = async () => {
    throw new Error('must not sign');
  };
  const unauthenticated = await call(null, {
    role: null,
    method: 'POST',
    path: '/firmware-update-grant',
    body: { grantPayload: firmwareUpdateGrantPayload },
    firmwareUpdateGrantIssuer: issuer,
  });
  assert.equal(unauthenticated.response.status, 401);
  assert.equal(unauthenticated.payload.error.code, 'unauthenticated');

  const ambiguous = await call(null, {
    role: 'owner',
    method: 'POST',
    path: '/firmware-update-grant',
    body: { grantPayload: firmwareUpdateGrantPayload, extra: true },
    firmwareUpdateGrantIssuer: issuer,
  });
  assert.equal(ambiguous.response.status, 400);
  assert.equal(ambiguous.payload.error.code, 'invalid_request');
});

test('protected login returns a no-store same-origin redirect to a sanitized Studio path', async () => {
  const safe = await call(null, {
    path: '/login?returnTo=%2F%3Fmode%3Dedit%23screen%3Dcard%26section%3Dpreferences',
  });

  assert.equal(safe.response.status, 302);
  assert.equal(safe.response.headers.get('location'), '/?mode=edit#screen=card&section=preferences');
  assert.equal(safe.payload, null);

  for (const returnTo of [
    'https://evil.example/steal',
    '//evil.example/steal',
    '/\\evil.example/steal',
    '/%0d%0aLocation:%20https://evil.example',
    'preferences',
  ]) {
    const result = await call(null, {
      path: `/login?returnTo=${encodeURIComponent(returnTo)}`,
    });
    assert.equal(result.response.status, 302, returnTo);
    assert.equal(result.response.headers.get('location'), '/', returnTo);
  }
});

test('login remains Access-protected and rejects non-GET requests', async () => {
  const unauthenticated = await call(null, { role: null, path: '/login?returnTo=%2Fprivate' });
  const wrongMethod = await call(null, { method: 'POST', path: '/login', body: {} });

  assert.equal(unauthenticated.response.status, 401);
  assert.equal(unauthenticated.payload.error.code, 'unauthenticated');
  assert.equal(wrongMethod.response.status, 405);
  assert.equal(wrongMethod.payload.error.code, 'method_not_allowed');
});

test('worker can create, list, open, and update a portable project', async () => {
  const store = createMemoryLibraryStore();
  const created = await createRemoteProject(store);

  assert.match(created.id, /^[0-9a-f-]{36}$/);
  assert.equal(created.title, 'Cloud Mandala');
  assert.equal(created.revision, 1);
  assert.equal(created.embeddedProjectId, 'lwproj-contract');

  const listed = await call(store, { path: '/projects?state=active' });
  assert.equal(listed.response.status, 200);
  assert.equal(listed.payload.projects.length, 1);
  assert.equal(listed.payload.projects[0].id, created.id);
  assert.equal('document' in listed.payload.projects[0], false);

  const opened = await call(store, { path: `/projects/${created.id}` });
  assert.equal(opened.response.status, 200);
  assert.equal(opened.payload.project.document.id, 'lwproj-contract');

  const changed = portableProject({ brightness: 0.42 });
  const updated = await call(store, {
    method: 'PUT',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, title: 'Cloud Mandala Edited', project: changed },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.payload.project.revision, 2);
  assert.equal(updated.payload.project.title, 'Cloud Mandala Edited');

  const reopened = await call(store, { path: `/projects/${created.id}` });
  assert.equal(reopened.payload.project.document.pattern.masterBrightness, 0.42);
});

test('owner has the same create, list, open, and update access', async () => {
  const store = createMemoryLibraryStore();
  const created = await call(store, {
    role: 'owner',
    email: 'owner@example.test',
    method: 'POST',
    path: '/projects',
    body: { title: 'Owner Work', project: portableProject({ id: 'owner-work' }) },
  });
  const id = created.payload.project.id;

  assert.equal(created.response.status, 201);
  assert.equal((await call(store, { role: 'owner', path: '/projects' })).payload.projects.length, 1);
  assert.equal((await call(store, { role: 'owner', path: `/projects/${id}` })).response.status, 200);
  assert.equal((await call(store, {
    role: 'owner',
    method: 'PUT',
    path: `/projects/${id}`,
    body: { baseRevision: 1, project: portableProject({ id: 'owner-work', brightness: 0.7 }) },
  })).payload.project.revision, 2);
});

test('updates require the current base revision and stale writes reveal no content', async () => {
  const store = createMemoryLibraryStore();
  const created = await createRemoteProject(store);

  const missing = await call(store, {
    method: 'PUT',
    path: `/projects/${created.id}`,
    body: { project: portableProject({ brightness: 0.5 }) },
  });
  assert.equal(missing.response.status, 400);
  assert.equal(missing.payload.error.code, 'invalid_request');

  const accepted = await call(store, {
    method: 'PUT',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, project: portableProject({ brightness: 0.5 }) },
  });
  assert.equal(accepted.response.status, 200);

  const stale = await call(store, {
    method: 'PUT',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, project: portableProject({ name: 'secret stale body' }) },
  });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.payload.error.code, 'revision_conflict');
  assert.doesNotMatch(JSON.stringify(stale.payload), /secret stale body|layout|pattern/i);
});

test('accepted changes append immutable history and restore creates a new head', async () => {
  const store = createMemoryLibraryStore();
  const created = await createRemoteProject(store);
  await call(store, {
    method: 'PUT',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, title: 'Renamed later', project: portableProject({ name: 'Renamed later', brightness: 0.25 }) },
  });

  const historyBefore = await call(store, { path: `/projects/${created.id}/revisions` });
  assert.deepEqual(historyBefore.payload.revisions.map(({ revision }) => revision), [2, 1]);
  assert.equal(historyBefore.payload.revisions.some(item => 'document' in item), false);

  const restored = await call(store, {
    method: 'POST',
    path: `/projects/${created.id}/revisions/1/restore`,
    body: { baseRevision: 2 },
  });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.payload.project.revision, 3);

  const opened = await call(store, { path: `/projects/${created.id}` });
  assert.equal(opened.payload.project.document.pattern.masterBrightness, 1);
  assert.equal(opened.payload.project.title, 'Contract Project');
  const historyAfter = await call(store, { path: `/projects/${created.id}/revisions` });
  assert.deepEqual(historyAfter.payload.revisions.map(({ revision }) => revision), [3, 2, 1]);
  assert.equal(new Set(historyAfter.payload.revisions.map(item => item.hash)).size, 2);
});

test('workers can duplicate and archive projects, and active/archived lists stay separate', async () => {
  const store = createMemoryLibraryStore();
  const created = await createRemoteProject(store);

  const duplicate = await call(store, {
    method: 'POST',
    path: `/projects/${created.id}/duplicate`,
    body: { title: 'Cloud Mandala Copy' },
  });
  assert.equal(duplicate.response.status, 201);
  assert.notEqual(duplicate.payload.project.id, created.id);
  assert.notEqual(duplicate.payload.project.embeddedProjectId, created.embeddedProjectId);
  assert.equal(duplicate.payload.project.revision, 1);

  const archived = await call(store, {
    method: 'POST',
    path: `/projects/${created.id}/archive`,
    body: { baseRevision: 1 },
  });
  assert.equal(archived.response.status, 200);
  assert.equal(archived.payload.project.archived, true);
  assert.equal(archived.payload.project.revision, 2);
  assert.deepEqual((await call(store, { path: '/projects?state=active' })).payload.projects.map(p => p.id), [duplicate.payload.project.id]);
  assert.deepEqual((await call(store, { path: '/projects?state=archived' })).payload.projects.map(p => p.id), [created.id]);

  const unarchived = await call(store, {
    method: 'POST',
    path: `/projects/${created.id}/unarchive`,
    body: { baseRevision: 2 },
  });
  assert.equal(unarchived.payload.project.archived, false);
  assert.equal(unarchived.payload.project.revision, 3);

  const history = await call(store, { path: `/projects/${created.id}/revisions` });
  assert.deepEqual(
    history.payload.revisions.map(({ revision, archived }) => ({ revision, archived })),
    [
      { revision: 3, archived: false },
      { revision: 2, archived: true },
      { revision: 1, archived: false },
    ],
  );
  assert.equal(new Set(history.payload.revisions.map(item => item.hash)).size, 1);
});

test('router forbids worker permanent deletion and permits confirmed owner deletion', async () => {
  const store = createMemoryLibraryStore();
  const created = await createRemoteProject(store);

  const workerDelete = await call(store, {
    method: 'DELETE',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, confirmation: 'DELETE' },
  });
  assert.equal(workerDelete.response.status, 403);
  assert.equal(workerDelete.payload.error.code, 'forbidden');
  assert.equal((await call(store, { path: `/projects/${created.id}` })).response.status, 200);

  const ownerDelete = await call(store, {
    role: 'owner',
    email: 'owner@example.test',
    method: 'DELETE',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, confirmation: 'DELETE' },
  });
  assert.equal(ownerDelete.response.status, 200);
  assert.deepEqual(ownerDelete.payload, { deleted: true });
  assert.equal((await call(store, { path: `/projects/${created.id}` })).response.status, 404);
});

test('owner assignment creates one reusable private draft and customer edits never change official work', async () => {
  const store = createMemoryLibraryStore();
  const { accountStore, accounts, identities } = await createNativeLibraryFixture();
  const official = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: '/projects',
    body: { title: 'Official Mandala', project: portableProject({ id: 'official-mandala' }) },
  });
  const assignmentPath = `/accounts/${accounts['customer-one'].id}/assignments`;

  const wrongOrigin = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: assignmentPath,
    origin: 'https://evil.example',
    body: { projectId: official.payload.project.id },
  });
  assert.equal(wrongOrigin.response.status, 403);
  assert.equal(wrongOrigin.payload.error.code, 'invalid_origin');

  const assigned = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: assignmentPath,
    body: { projectId: official.payload.project.id },
  });
  assert.equal(assigned.response.status, 201);
  assert.equal(assigned.payload.assignment.projectId, official.payload.project.id);
  assert.equal(assigned.payload.assignment.project.draftOfProjectId, official.payload.project.id);
  assert.equal(assigned.payload.assignment.project.officialTitle, 'Official Mandala');
  const draftId = assigned.payload.assignment.draftProjectId;

  const assignedAgain = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: assignmentPath,
    requestId: 'assign-the-same-pair-again',
    body: { projectId: official.payload.project.id },
  });
  assert.equal(assignedAgain.response.status, 200);
  assert.equal(assignedAgain.payload.assignment.draftProjectId, draftId);
  assert.equal((await call(store, {
    identity: identities.owner,
    accountStore,
    path: assignmentPath,
  })).payload.assignments.length, 1);

  for (const identity of [identities.owner, {
    email: 'worker@example.test', role: 'worker', subject: 'worker-subject',
  }]) {
    const shared = await call(store, { identity, accountStore, path: '/projects' });
    assert.deepEqual(shared.payload.projects.map(project => project.id), [official.payload.project.id]);
  }

  const customerProjects = await call(store, {
    identity: identities['customer-one'], accountStore, path: '/projects',
  });
  assert.deepEqual(customerProjects.payload.projects.map(project => project.id), [draftId]);
  assert.equal(customerProjects.payload.projects[0].draftOfProjectId, official.payload.project.id);
  assert.equal('createdBy' in customerProjects.payload.projects[0], false);
  assert.equal('lastEditor' in customerProjects.payload.projects[0], false);

  const draft = await call(store, {
    identity: identities['customer-one'], accountStore, path: `/projects/${draftId}`,
  });
  const changedDocument = structuredClone(draft.payload.project.document);
  changedDocument.name = 'Customer Renamed Copy';
  changedDocument.pattern.masterBrightness = 0.21;
  const updated = await call(store, {
    identity: identities['customer-one'],
    accountStore,
    method: 'PUT',
    path: `/projects/${draftId}`,
    body: { baseRevision: 1, title: 'Customer Renamed Copy', project: changedDocument },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.payload.project.revision, 2);
  const customerHistory = await call(store, {
    identity: identities['customer-one'], accountStore, path: `/projects/${draftId}/revisions`,
  });
  assert.deepEqual(customerHistory.payload.revisions.map(revision => revision.revision), [2, 1]);
  assert.equal(customerHistory.payload.revisions.every(revision => !('editor' in revision)), true);
  const customerJson = JSON.stringify({
    list: customerProjects.payload,
    read: draft.payload,
    update: updated.payload,
    history: customerHistory.payload,
  });
  assert.doesNotMatch(customerJson, /Sensitive Owner Label|\(owner\)|customer one|\(customer-one\)/i);

  const restorePath = `/projects/${draftId}/revisions/1/restore`;
  const restored = await call(store, {
    identity: identities['customer-one'],
    accountStore, method: 'POST', path: restorePath, body: { baseRevision: 2 },
  });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.payload.project.revision, 3);
  assert.equal('lastEditor' in restored.payload.project, false);
  assert.equal('createdBy' in restored.payload.project, false);
  const restoredDraft = await call(store, {
    identity: identities['customer-one'], accountStore, path: `/projects/${draftId}`,
  });
  assert.deepEqual(restoredDraft.payload.project.document, draft.payload.project.document);
  const restoredHistory = await call(store, {
    identity: identities['customer-one'], accountStore, path: `/projects/${draftId}/revisions`,
  });
  assert.deepEqual(restoredHistory.payload.revisions.map(revision => revision.revision), [3, 2, 1]);
  const staleRestore = await call(store, {
    identity: identities['customer-one'],
    accountStore, method: 'POST', path: restorePath, requestId: 'customer-stale-restore',
    body: { baseRevision: 2 },
  });
  assert.equal(staleRestore.response.status, 409);
  assert.equal(staleRestore.payload.error.code, 'revision_conflict');

  const unchangedOfficial = await call(store, {
    identity: identities.owner, accountStore, path: `/projects/${official.payload.project.id}`,
  });
  assert.equal(unchangedOfficial.payload.project.revision, 1);
  assert.equal(unchangedOfficial.payload.project.title, 'Official Mandala');
  assert.equal(unchangedOfficial.payload.project.document.pattern.masterBrightness, 1);

  const unassigned = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'DELETE',
    path: `${assignmentPath}/${official.payload.project.id}`,
  });
  assert.equal(unassigned.response.status, 200);
  assert.deepEqual(unassigned.payload, { unassigned: true });
  assert.deepEqual((await call(store, {
    identity: identities['customer-one'], accountStore, path: '/projects',
  })).payload.projects, []);
  assert.equal((await call(store, {
    identity: identities['customer-one'], accountStore, path: `/projects/${draftId}`,
  })).response.status, 404);

  const unauthorizedRestore = await call(store, {
    identity: identities['customer-one'],
    accountStore, method: 'POST', path: restorePath, requestId: 'unassigned-customer-restore',
    body: { baseRevision: 3 },
  });
  assert.equal(unauthorizedRestore.response.status, 404);

  const reassigned = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: assignmentPath,
    requestId: 'reassign-preserved-draft',
    body: { projectId: official.payload.project.id },
  });
  assert.equal(reassigned.payload.assignment.draftProjectId, draftId);
  assert.equal(reassigned.payload.assignment.project.revision, 3);
});

test('customers cannot discover official or other customer projects and cannot use shared-library mutations', async () => {
  const store = createMemoryLibraryStore();
  const { accountStore, accounts, identities } = await createNativeLibraryFixture();
  const official = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: '/projects',
    body: { title: 'Private Official', project: portableProject({ id: 'private-official' }) },
  });
  const assignments = {};
  for (const username of ['customer-one', 'customer-two']) {
    assignments[username] = await call(store, {
      identity: identities.owner,
      accountStore,
      method: 'POST',
      path: `/accounts/${accounts[username].id}/assignments`,
      requestId: `assign-${username}`,
      body: { projectId: official.payload.project.id },
    });
    assert.equal(assignments[username].response.status, 201);
  }
  const customer = identities['customer-one'];
  const ownDraftId = assignments['customer-one'].payload.assignment.draftProjectId;
  const otherDraftId = assignments['customer-two'].payload.assignment.draftProjectId;

  for (const hiddenId of [official.payload.project.id, otherDraftId, 'missing-project']) {
    const hidden = await call(store, { identity: customer, accountStore, path: `/projects/${hiddenId}` });
    assert.equal(hidden.response.status, 404, hiddenId);
    assert.equal(hidden.payload.error.code, 'not_found');
    const denied = await call(store, {
      identity: customer, accountStore, method: 'POST',
      path: `/projects/${hiddenId}/revisions/1/restore`, body: { baseRevision: 1 },
    });
    assert.equal(denied.response.status, 404, hiddenId);
    assert.equal(denied.payload.error.code, 'not_found');
  }

  const deniedRoutes = [
    ['POST', '/projects', { title: 'No', project: portableProject({ id: 'customer-create' }) }],
    ['POST', `/projects/${ownDraftId}/duplicate`, {}],
    ['POST', `/projects/${ownDraftId}/archive`, { baseRevision: 1 }],
    ['POST', `/projects/${ownDraftId}/unarchive`, { baseRevision: 1 }],
    ['DELETE', `/projects/${ownDraftId}`, { baseRevision: 1, confirmation: 'DELETE' }],
    ['GET', '/assets/custom-patterns', undefined],
    ['PUT', '/assets/custom-patterns', { baseRevision: 0, value: { patterns: [] } }],
    ['GET', '/backup', undefined],
    ['POST', '/restore', { format: LIBRARY_BACKUP_FORMAT, version: 1, projects: [], workspaceAssets: [] }],
  ];
  for (const [method, path, body] of deniedRoutes) {
    const denied = await call(store, { identity: customer, accountStore, method, path, body });
    assert.equal(denied.response.status, 403, `${method} ${path}`);
    assert.equal(denied.payload.error.code, 'forbidden');
  }
});

test('only owners review customer drafts and promotion appends conflict-safe official history', async () => {
  const store = createMemoryLibraryStore();
  const { accountStore, accounts, identities } = await createNativeLibraryFixture();
  const official = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: '/projects',
    body: { title: 'Canonical Title', project: portableProject({ id: 'canonical-id' }) },
  });
  const assigned = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: `/accounts/${accounts['customer-one'].id}/assignments`,
    body: { projectId: official.payload.project.id },
  });
  assert.equal(assigned.response.status, 201);
  const draftId = assigned.payload.assignment.draftProjectId;
  const draft = await call(store, {
    identity: identities['customer-one'], accountStore, path: `/projects/${draftId}`,
  });
  const customerDocument = structuredClone(draft.payload.project.document);
  customerDocument.id = draft.payload.project.embeddedProjectId;
  customerDocument.name = 'Customer Draft Name';
  customerDocument.pattern.masterBrightness = 0.38;
  await call(store, {
    identity: identities['customer-one'], accountStore, method: 'PUT', path: `/projects/${draftId}`,
    body: { baseRevision: 1, title: 'Customer Draft Title', project: customerDocument },
  });

  const ownerDrafts = await call(store, {
    identity: identities.owner,
    accountStore,
    path: `/projects/${official.payload.project.id}/drafts`,
  });
  assert.equal(ownerDrafts.response.status, 200);
  assert.deepEqual(ownerDrafts.payload.drafts.map(project => project.id), [draftId]);
  assert.equal((await call(store, {
    identity: identities.owner, accountStore, path: `/projects/${draftId}`,
  })).response.status, 200);
  assert.equal((await call(store, {
    identity: { email: 'worker@example.test', role: 'worker', subject: 'worker-subject' },
    accountStore,
    path: `/projects/${official.payload.project.id}/drafts`,
  })).response.status, 403);
  assert.equal((await call(store, {
    identity: { email: 'worker@example.test', role: 'worker', subject: 'worker-subject' },
    accountStore,
    method: 'POST',
    path: `/projects/${draftId}/promote`,
    body: { officialBaseRevision: 1, draftBaseRevision: 2 },
  })).response.status, 403);

  for (const [path, body] of [
    [`/projects/${draftId}/duplicate`, {}],
    [`/projects/${draftId}/archive`, { baseRevision: 2 }],
    [`/projects/${draftId}/revisions/1/restore`, { baseRevision: 2 }],
  ]) {
    const denied = await call(store, {
      identity: identities.owner,
      accountStore,
      method: 'POST',
      path,
      requestId: `owner-draft-denied-${path.split('/').at(-1)}`,
      body,
    });
    assert.equal(denied.response.status, 403, path);
    assert.equal(denied.payload.error.code, 'forbidden');
  }

  const missingDraftBase = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: `/projects/${draftId}/promote`,
    body: { officialBaseRevision: 1 },
  });
  assert.equal(missingDraftBase.response.status, 400);
  assert.equal(missingDraftBase.payload.error.code, 'invalid_request');

  const conflict = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: `/projects/${draftId}/promote`,
    body: { officialBaseRevision: 0, draftBaseRevision: 2 },
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.payload.error.code, 'revision_conflict');

  const savedAfterReview = structuredClone(customerDocument);
  savedAfterReview.pattern.masterBrightness = 0.47;
  const concurrentSave = await call(store, {
    identity: identities['customer-one'],
    accountStore,
    method: 'PUT',
    path: `/projects/${draftId}`,
    requestId: 'save-after-owner-review',
    body: { baseRevision: 2, title: 'Customer Draft Title', project: savedAfterReview },
  });
  assert.equal(concurrentSave.payload.project.revision, 3);

  const staleDraftPromotion = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: `/projects/${draftId}/promote`,
    requestId: 'promote-stale-draft-review',
    body: { officialBaseRevision: 1, draftBaseRevision: 2 },
  });
  assert.equal(staleDraftPromotion.response.status, 409);
  assert.equal(staleDraftPromotion.payload.error.code, 'revision_conflict');
  assert.equal((await call(store, {
    identity: identities.owner, accountStore, path: `/projects/${official.payload.project.id}`,
  })).payload.project.revision, 1);

  const promoted = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: `/projects/${draftId}/promote`,
    requestId: 'promote-draft',
    body: { officialBaseRevision: 1, draftBaseRevision: 3 },
  });
  assert.equal(promoted.response.status, 200);
  assert.equal(promoted.payload.project.id, official.payload.project.id);
  assert.equal(promoted.payload.project.revision, 2);
  assert.equal(promoted.payload.project.title, 'Canonical Title');
  assert.equal(promoted.payload.project.embeddedProjectId, 'canonical-id');

  const opened = await call(store, {
    identity: identities.owner, accountStore, path: `/projects/${official.payload.project.id}`,
  });
  assert.equal(opened.payload.project.document.id, 'canonical-id');
  assert.equal(opened.payload.project.document.name, 'Canonical Title');
  assert.equal(opened.payload.project.document.pattern.masterBrightness, 0.47);
  assert.deepEqual((await call(store, {
    identity: identities.owner,
    accountStore,
    path: `/projects/${official.payload.project.id}/revisions`,
  })).payload.revisions.map(revision => revision.revision), [2, 1]);

  const replay = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: `/projects/${draftId}/promote`,
    requestId: 'promote-draft',
    body: { officialBaseRevision: 2, draftBaseRevision: 3 },
  });
  assert.equal(replay.response.status, 409);
  assert.equal(replay.payload.error.code, 'idempotency_conflict');
});

test('owners can inspect and remove assignments after customer disable or role change', async () => {
  const store = createMemoryLibraryStore();
  const { accountStore, accounts, identities } = await createNativeLibraryFixture();
  const official = await call(store, {
    identity: identities.owner,
    accountStore,
    method: 'POST',
    path: '/projects',
    body: { title: 'Cleanup Official', project: portableProject({ id: 'cleanup-official' }) },
  });
  for (const username of ['customer-one', 'customer-two']) {
    const assigned = await call(store, {
      identity: identities.owner,
      accountStore,
      method: 'POST',
      path: `/accounts/${accounts[username].id}/assignments`,
      requestId: `cleanup-assign-${username}`,
      body: { projectId: official.payload.project.id },
    });
    assert.equal(assigned.response.status, 201);
  }
  await accountStore.setAccountStatus({ id: accounts['customer-one'].id, status: 'disabled' });
  await accountStore.setAccountRole({ id: accounts['customer-two'].id, role: 'worker' });

  for (const username of ['customer-one', 'customer-two']) {
    const path = `/accounts/${accounts[username].id}/assignments`;
    const listed = await call(store, { identity: identities.owner, accountStore, path });
    assert.equal(listed.response.status, 200);
    assert.equal(listed.payload.assignments.length, 1);

    const creationDenied = await call(store, {
      identity: identities.owner,
      accountStore,
      method: 'POST',
      path,
      requestId: `cleanup-reassign-${username}`,
      body: { projectId: official.payload.project.id },
    });
    assert.equal(creationDenied.response.status, 400);
    assert.equal(creationDenied.payload.error.code, 'invalid_assignment');

    const removed = await call(store, {
      identity: identities.owner,
      accountStore,
      method: 'DELETE',
      path: `${path}/${official.payload.project.id}`,
      requestId: `cleanup-unassign-${username}`,
    });
    assert.equal(removed.response.status, 200);
    assert.deepEqual((await call(store, { identity: identities.owner, accountStore, path })).payload.assignments, []);
  }

  const worker = {
    accountId: accounts['customer-two'].id,
    username: 'customer-two',
    displayName: 'customer two',
    role: 'worker',
    mustChangePassword: false,
    subject: `account:${accounts['customer-two'].id}`,
  };
  const denied = await call(store, {
    identity: worker,
    accountStore,
    path: `/accounts/${accounts['customer-one'].id}/assignments`,
  });
  assert.equal(denied.response.status, 403);
});

test('workspace assets use optimistic revisions and preserve their history in backup', async () => {
  const store = createMemoryLibraryStore();
  const value = { patterns: [{ id: 'custom-wave', source: 'return [255, 0, 0]' }] };

  const written = await call(store, {
    method: 'PUT',
    path: '/assets/custom-patterns',
    body: { baseRevision: 0, value },
  });
  assert.equal(written.response.status, 200);
  assert.equal(written.payload.asset.revision, 1);

  const read = await call(store, { path: '/assets/custom-patterns' });
  assert.deepEqual(read.payload.asset.value, value);

  const stale = await call(store, {
    method: 'PUT',
    path: '/assets/custom-patterns',
    body: { baseRevision: 0, value: { patterns: [] } },
  });
  assert.equal(stale.response.status, 409);
});

test('master backup round-trips additively with collision-safe identities', async () => {
  const source = createMemoryLibraryStore();
  const created = await createRemoteProject(source);
  await call(source, {
    method: 'PUT',
    path: `/projects/${created.id}`,
    body: { baseRevision: 1, project: portableProject({ brightness: 0.33 }) },
  });
  await call(source, {
    method: 'PUT',
    path: '/assets/pattern-lab-drafts',
    body: { baseRevision: 0, value: { drafts: [{ id: 'draft-1', code: 'return 1' }] } },
  });

  const exported = await call(source, { path: '/backup' });
  assert.equal(exported.response.status, 200);
  assert.equal(exported.payload.format, LIBRARY_BACKUP_FORMAT);
  assert.equal(exported.payload.version, LIBRARY_BACKUP_VERSION);
  assert.equal(typeof exported.payload.exportedAt, 'string');
  assert.equal(exported.payload.projects[0].revisions.length, 2);
  assert.equal(exported.payload.workspaceAssets[0].revisions.length, 1);
  assert.doesNotMatch(JSON.stringify(exported.payload), /worker@example\.test|worker-subject/);

  const target = createMemoryLibraryStore();
  await createRemoteProject(target);
  const imported = await call(target, {
    method: 'POST',
    path: '/restore',
    body: exported.payload,
  });
  assert.equal(imported.response.status, 200);
  assert.deepEqual(imported.payload.summary, { projectsCreated: 1, assetsCreated: 1 });

  const projects = (await call(target, { path: '/projects' })).payload.projects;
  assert.equal(projects.length, 2);
  assert.equal(new Set(projects.map(item => item.id)).size, 2);
  assert.equal(new Set(projects.map(item => item.embeddedProjectId)).size, 2);
  assert.match(projects.find(item => item.embeddedProjectId !== 'lwproj-contract')?.title || '', /restored/i);

  const restoredAsset = await call(target, { path: '/assets/pattern-lab-drafts' });
  assert.equal(restoredAsset.payload.asset.value.drafts[0].id, 'draft-1');
});

test('validation rejects future projects, malformed backup envelopes, and oversized content', () => {
  assert.throws(
    () => validatePortableProject({ ...portableProject(), version: 999 }, { maxBytes: MAX_BYTES }),
    error => error.code === 'invalid_project',
  );
  assert.throws(
    () => validatePortableProject(portableProject({ name: 'x'.repeat(4096) }), { maxBytes: 100 }),
    error => error.code === 'payload_too_large',
  );
  assert.throws(
    () => validateMasterBackup(
      { format: LIBRARY_BACKUP_FORMAT, version: 2 },
      { maxBackupBytes: MAX_BYTES, maxEntryBytes: MAX_BYTES },
    ),
    error => error.code === 'invalid_backup',
  );
});

test('master restore rejects duplicate workspace asset kinds without counting or overwriting them', async () => {
  const store = createMemoryLibraryStore();
  const duplicateAsset = {
    kind: 'custom-patterns',
    currentRevision: 1,
    revisions: [{ revision: 1, value: { patterns: [] } }],
  };
  const backup = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    exportedAt: '2026-08-01T00:00:00.000Z',
    projects: [],
    workspaceAssets: [duplicateAsset, structuredClone(duplicateAsset)],
  };

  const restored = await call(store, { method: 'POST', path: '/restore', body: backup });
  assert.equal(restored.response.status, 400);
  assert.equal(restored.payload.error.code, 'invalid_backup');
  assert.equal((await call(store, { path: '/assets/custom-patterns' })).response.status, 404);
});

test('master backup enforces the normal per-revision limit separately from its whole-file limit', () => {
  const backup = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    exportedAt: '2026-08-01T00:00:00.000Z',
    projects: [],
    workspaceAssets: [{
      kind: 'custom-patterns',
      currentRevision: 1,
      revisions: [{ revision: 1, value: { source: 'x'.repeat(600) } }],
    }],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(backup)) < 4096);

  assert.throws(
    () => validateMasterBackup(backup, { maxBackupBytes: 4096, maxEntryBytes: 256 }),
    error => error.code === 'payload_too_large' && error.status === 413,
  );
});

test('router rejects master backups over the default 8 MiB cap before calling the store', async () => {
  let importCalls = 0;
  const store = {
    importBackup: async () => {
      importCalls += 1;
      return { projectsCreated: 0, assetsCreated: 0 };
    },
  };
  const largeProject = portableProject();
  largeProject.padding = 'x'.repeat(1_700_000);
  const backup = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    exportedAt: '2026-08-01T00:00:00.000Z',
    projects: [{
      id: 'large-backup',
      title: 'Large backup',
      archived: false,
      currentRevision: 5,
      revisions: Array.from({ length: 5 }, (_, index) => ({
        revision: index + 1,
        document: largeProject,
      })),
    }],
    workspaceAssets: [],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(backup)) > 8 * 1024 * 1024);

  const restored = await call(store, {
    method: 'POST',
    path: '/restore',
    body: backup,
    maxBytes: 2 * 1024 * 1024,
  });
  assert.equal(restored.response.status, 413);
  assert.equal(restored.payload.error.code, 'payload_too_large');
  assert.equal(importCalls, 0);
});

test('reusing an accepted idempotency key is rejected without a second mutation', async () => {
  const store = createMemoryLibraryStore();
  const requestId = crypto.randomUUID();
  const first = await call(store, {
    method: 'POST',
    path: '/projects',
    requestId,
    body: { title: 'Once', project: portableProject() },
  });
  const second = await call(store, {
    method: 'POST',
    path: '/projects',
    requestId,
    body: { title: 'Twice', project: portableProject({ id: 'lwproj-twice' }) },
  });

  assert.equal(first.response.status, 201);
  assert.equal(second.response.status, 409);
  assert.equal(second.payload.error.code, 'idempotency_conflict');
  assert.equal((await call(store, { path: '/projects' })).payload.projects.length, 1);
});

test('concurrent same-base updates atomically accept one revision and reject one stale write', async () => {
  const store = createMemoryLibraryStore();
  const created = await createRemoteProject(store);

  const settled = await Promise.allSettled([
    call(store, {
      method: 'PUT',
      path: `/projects/${created.id}`,
      body: { baseRevision: 1, project: portableProject({ brightness: 0.2 }) },
    }),
    call(store, {
      method: 'PUT',
      path: `/projects/${created.id}`,
      body: { baseRevision: 1, project: portableProject({ brightness: 0.8 }) },
    }),
  ]);

  assert.deepEqual(settled.map(result => result.status), ['fulfilled', 'fulfilled']);
  assert.deepEqual(
    settled.map(result => result.value.response.status).sort((left, right) => left - right),
    [200, 409],
  );
  const history = await call(store, { path: `/projects/${created.id}/revisions` });
  assert.deepEqual(history.payload.revisions.map(item => item.revision), [2, 1]);
});

test('concurrent creates atomically reserve an idempotency key for exactly one mutation', async () => {
  const store = createMemoryLibraryStore();
  const requestId = crypto.randomUUID();

  const settled = await Promise.allSettled([
    call(store, {
      method: 'POST',
      path: '/projects',
      requestId,
      body: { title: 'First contender', project: portableProject({ id: 'first-contender' }) },
    }),
    call(store, {
      method: 'POST',
      path: '/projects',
      requestId,
      body: { title: 'Second contender', project: portableProject({ id: 'second-contender' }) },
    }),
  ]);

  assert.deepEqual(settled.map(result => result.status), ['fulfilled', 'fulfilled']);
  assert.deepEqual(
    settled.map(result => result.value.response.status).sort((left, right) => left - right),
    [201, 409],
  );
  assert.equal(
    settled.find(result => result.value.response.status === 409).value.payload.error.code,
    'idempotency_conflict',
  );
  assert.equal((await call(store, { path: '/projects' })).payload.projects.length, 1);
});

test('router preserves safe errors from any store implementation without leaking its message', async () => {
  const store = createMemoryLibraryStore();
  store.updateProject = async () => {
    throw Object.assign(new Error('secret project content'), {
      code: 'revision_conflict',
      status: 409,
    });
  };
  const result = await call(store, {
    method: 'PUT',
    path: '/projects/production-store-id',
    body: { baseRevision: 1, project: portableProject() },
  });

  assert.equal(result.response.status, 409);
  assert.equal(result.payload.error.code, 'revision_conflict');
  assert.doesNotMatch(JSON.stringify(result.payload), /secret project content/i);
});

test('projects expose the card they were last saved to, and a duplicate does not inherit it', async () => {
  const store = createMemoryLibraryStore();
  const binding = { cardId: 'lw-b0fe81f61b44', projectRevision: 3, at: 1700000000000 };
  const unbound = await createRemoteProject(store);
  assert.equal(unbound.boundCardId, null);
  const bound = await createRemoteProject(store, {
    title: 'Bound',
    project: { ...portableProject({ id: 'lwproj-bound' }), cardBinding: binding },
  });
  assert.equal(bound.boundCardId, 'lw-b0fe81f61b44');
  assert.equal(bound.boundCardRevision, 3);
  assert.equal(unbound.boundCardRevision, null);
  const listed = (await call(store, { path: '/projects' })).payload.projects;
  assert.equal(listed.find(p => p.id === bound.id).boundCardId, 'lw-b0fe81f61b44');

  const badId = await createRemoteProject(store, {
    title: 'Bad',
    project: { ...portableProject({ id: 'lwproj-bad' }), cardBinding: { ...binding, cardId: 'nope' } },
  });
  assert.equal(badId.boundCardId, null);

  const duplicate = await call(store, {
    method: 'POST',
    path: `/projects/${bound.id}/duplicate`,
    body: {},
  });
  assert.equal(duplicate.payload.project.boundCardId, null);

  const moved = await call(store, {
    method: 'PUT',
    path: `/projects/${bound.id}`,
    body: {
      baseRevision: 1,
      project: { ...portableProject({ id: 'lwproj-bound' }), cardBinding: { ...binding, cardId: 'lw-aaaaaaaaaaaa' } },
    },
  });
  assert.equal(moved.payload.project.boundCardId, 'lw-aaaaaaaaaaaa');
  const restored = await call(store, {
    method: 'POST',
    path: `/projects/${bound.id}/revisions/1/restore`,
    body: { baseRevision: 2 },
  });
  assert.equal(restored.payload.project.boundCardId, 'lw-b0fe81f61b44');
});

const BOUND_CARD = { cardId: 'lw-b0fe81f61b44', projectRevision: 3, at: 1700000000000 };

async function createSharedFixture() {
  const store = createMemoryLibraryStore();
  const fixture = await createNativeLibraryFixture();
  const official = await call(store, {
    identity: fixture.identities.owner,
    accountStore: fixture.accountStore,
    method: 'POST',
    path: '/projects',
    body: {
      title: 'Shared Mandala',
      project: {
        ...portableProject({ id: 'lwproj-shared' }),
        cardBinding: BOUND_CARD,
        origin: { kind: 'card-partial', cardId: 'lw-b0fe81f61b44', at: 1 },
      },
    },
  });
  assert.equal(official.response.status, 201);
  return { store, ...fixture, official: official.payload.project };
}

async function shareProject(fixture, who = 'owner') {
  return call(fixture.store, {
    identity: fixture.identities[who],
    accountStore: fixture.accountStore,
    method: 'POST',
    path: `/projects/${fixture.official.id}/share`,
    body: {},
  });
}

function tokenOf(url) {
  return new URL(url).searchParams.get('share');
}

function redeem(fixture, token, who = 'customer-one') {
  return call(fixture.store, {
    identity: fixture.identities[who],
    accountStore: fixture.accountStore,
    method: 'POST',
    path: `/shares/${token}/redeem`,
    body: {},
  });
}

test('owner and worker create share links from the request origin and customers cannot', async () => {
  const fixture = await createSharedFixture();
  const created = await shareProject(fixture);
  assert.equal(created.response.status, 201);
  assert.match(created.payload.url, /^https:\/\/led\.mandalacodes\.com\/\?share=[A-Za-z0-9_-]{43}$/);
  assert.equal(created.payload.share.revision, 1);
  assert.equal(created.payload.share.status, 'active');
  assert.equal(created.payload.share.redeemCount, 0);
  assert.equal(
    Date.parse(created.payload.share.expiresAt) - Date.parse(created.payload.share.createdAt),
    30 * 24 * 60 * 60 * 1000,
  );
  assert.equal(JSON.stringify(created.payload.share).includes(tokenOf(created.payload.url)), false);

  const byWorker = await call(fixture.store, {
    method: 'POST', path: `/projects/${fixture.official.id}/share`, body: {},
  });
  assert.equal(byWorker.response.status, 201);

  const byCustomer = await shareProject(fixture, 'customer-one');
  assert.equal(byCustomer.response.status, 403);

  const listed = await call(fixture.store, { path: `/projects/${fixture.official.id}/shares` });
  assert.equal(listed.payload.shares.length, 2);
  assert.equal(JSON.stringify(listed.payload).includes(tokenOf(created.payload.url)), false);
  const customerList = await call(fixture.store, {
    identity: fixture.identities['customer-one'],
    accountStore: fixture.accountStore,
    path: `/projects/${fixture.official.id}/shares`,
  });
  assert.equal(customerList.response.status, 403);
});

test('redeeming a share gives a customer their own copy and never changes the original', async () => {
  const fixture = await createSharedFixture();
  const token = tokenOf((await shareProject(fixture)).payload.url);
  const before = await call(fixture.store, { path: `/projects/${fixture.official.id}` });

  const redeemed = await redeem(fixture, token);
  assert.equal(redeemed.response.status, 201);
  const copy = redeemed.payload.project;
  assert.notEqual(copy.id, fixture.official.id);
  assert.notEqual(copy.embeddedProjectId, 'lwproj-shared');
  assert.equal(copy.title, 'Shared Mandala');
  assert.equal(copy.boundCardId, null);
  for (const key of ['draftOfProjectId', 'draftOwnerAccountId', 'officialTitle', 'createdBy', 'lastEditor']) {
    assert.equal(key in copy, false, key);
  }
  assert.equal(JSON.stringify(redeemed.payload).includes(fixture.official.id), false);

  const customer = fixture.identities['customer-one'];
  const opened = await call(fixture.store, {
    identity: customer, accountStore: fixture.accountStore, path: `/projects/${copy.id}`,
  });
  assert.equal(opened.response.status, 200);
  assert.equal('cardBinding' in opened.payload.project.document, false);
  assert.equal(opened.payload.project.document.origin, null);
  assert.equal(opened.payload.project.document.id, copy.embeddedProjectId);

  // The recipient cannot reach the original or its history.
  for (const path of [`/projects/${fixture.official.id}`, `/projects/${fixture.official.id}/revisions`]) {
    const denied = await call(fixture.store, {
      identity: customer, accountStore: fixture.accountStore, path,
    });
    assert.equal(denied.response.status, 404, path);
  }
  const mine = await call(fixture.store, {
    identity: customer, accountStore: fixture.accountStore, path: '/projects',
  });
  assert.deepEqual(mine.payload.projects.map(project => project.id), [copy.id]);
  const other = await call(fixture.store, {
    identity: fixture.identities['customer-two'], accountStore: fixture.accountStore, path: '/projects',
  });
  assert.deepEqual(other.payload.projects, []);

  // Editing the copy leaves the original exactly as it was.
  const edited = structuredClone(opened.payload.project.document);
  edited.name = 'My Remix';
  const updated = await call(fixture.store, {
    identity: customer,
    accountStore: fixture.accountStore,
    method: 'PUT',
    path: `/projects/${copy.id}`,
    body: { baseRevision: 1, project: edited },
  });
  assert.equal(updated.response.status, 200);
  const after = await call(fixture.store, { path: `/projects/${fixture.official.id}` });
  assert.deepEqual(after.payload.project, before.payload.project);
  assert.equal(after.payload.project.document.cardBinding.cardId, 'lw-b0fe81f61b44');
  assert.equal(after.payload.project.revision, 1);

  const share = (await call(fixture.store, { path: `/projects/${fixture.official.id}/shares` })).payload.shares[0];
  assert.equal(share.redeemCount, 1);
});

test('redeeming the same share twice returns the same copy', async () => {
  const fixture = await createSharedFixture();
  const token = tokenOf((await shareProject(fixture)).payload.url);
  const first = await redeem(fixture, token);
  const second = await redeem(fixture, token);
  assert.equal(first.response.status, 201);
  assert.equal(second.response.status, 200);
  assert.equal(second.payload.project.id, first.payload.project.id);
  const mine = await call(fixture.store, {
    identity: fixture.identities['customer-one'], accountStore: fixture.accountStore, path: '/projects',
  });
  assert.equal(mine.payload.projects.length, 1);
  const share = (await call(fixture.store, { path: `/projects/${fixture.official.id}/shares` })).payload.shares[0];
  assert.equal(share.redeemCount, 1);

  const another = await redeem(fixture, token, 'customer-two');
  assert.equal(another.response.status, 201);
  assert.notEqual(another.payload.project.id, first.payload.project.id);
});

test('revoked, expired, unknown, and non-customer share redemptions are refused', async () => {
  const fixture = await createSharedFixture();
  const created = await shareProject(fixture);
  const token = tokenOf(created.payload.url);

  const unknown = await redeem(fixture, 'A'.repeat(43));
  assert.equal(unknown.response.status, 404);
  assert.equal(unknown.payload.error.code, 'share_unavailable');
  assert.equal((await redeem(fixture, 'not-a-token')).response.status, 404);

  const ownerRedeem = await call(fixture.store, {
    identity: fixture.identities.owner,
    accountStore: fixture.accountStore,
    method: 'POST',
    path: `/shares/${token}/redeem`,
    body: {},
  });
  assert.equal(ownerRedeem.response.status, 403);

  const revoked = await call(fixture.store, {
    method: 'DELETE', path: `/projects/${fixture.official.id}/shares/${created.payload.share.id}`, body: {},
  });
  assert.equal(revoked.response.status, 200);
  assert.equal(revoked.payload.share.status, 'revoked');
  const afterRevoke = await redeem(fixture, token);
  assert.equal(afterRevoke.response.status, 404);
  assert.equal(afterRevoke.payload.error.code, 'share_unavailable');

  // A link made on 2020-01-01 lasts until 2020-01-31.
  let clock = '2020-01-01T00:00:00.000Z';
  const clockedStore = createMemoryLibraryStore({ now: () => clock });
  const old = await call(clockedStore, {
    identity: fixture.identities.owner,
    accountStore: fixture.accountStore,
    method: 'POST',
    path: '/projects',
    body: { title: 'Old', project: portableProject({ id: 'lwproj-old' }) },
  });
  const oldShare = await shareProject({ ...fixture, store: clockedStore, official: old.payload.project });
  assert.equal(oldShare.payload.share.expiresAt, '2020-01-31T00:00:00.000Z');
  const clockedFixture = { ...fixture, store: clockedStore };
  clock = '2020-01-30T00:00:00.000Z';
  assert.equal((await redeem(clockedFixture, tokenOf(oldShare.payload.url))).response.status, 201);
  clock = '2020-03-01T00:00:00.000Z';
  const expired = await redeem(clockedFixture, tokenOf(oldShare.payload.url), 'customer-two');
  assert.equal(expired.response.status, 404);
  assert.equal(expired.payload.error.code, 'share_unavailable');
});

test('share redemptions are rate limited per account', async () => {
  const fixture = await createSharedFixture();
  let last;
  for (let attempt = 0; attempt < 31; attempt += 1) {
    last = await redeem(fixture, 'B'.repeat(43));
  }
  assert.equal(last.response.status, 429);
  assert.equal(last.payload.error.code, 'rate_limited');
});

test('deleting the official project removes its share links', async () => {
  const fixture = await createSharedFixture();
  const token = tokenOf((await shareProject(fixture)).payload.url);
  const removed = await call(fixture.store, {
    identity: fixture.identities.owner,
    accountStore: fixture.accountStore,
    method: 'DELETE',
    path: `/projects/${fixture.official.id}`,
    body: { baseRevision: 1, confirmation: 'DELETE' },
  });
  assert.equal(removed.response.status, 200);
  assert.equal((await redeem(fixture, token)).response.status, 404);
});

test('a share-born copy never flows back, and it survives deleting the original', async () => {
  const fixture = await createSharedFixture();
  const token = tokenOf((await shareProject(fixture)).payload.url);
  const copy = (await redeem(fixture, token)).payload.project;
  const owner = fixture.identities.owner;
  const callOwner = options => call(fixture.store, { identity: owner, accountStore: fixture.accountStore, ...options });

  // A copy someone was assigned by the owner is still reviewable.
  const assigned = await callOwner({
    method: 'POST',
    path: `/accounts/${fixture.accounts['customer-two'].id}/assignments`,
    body: { projectId: fixture.official.id },
  });
  assert.equal(assigned.response.status, 201);
  const drafts = await callOwner({ path: `/projects/${fixture.official.id}/drafts` });
  assert.deepEqual(drafts.payload.drafts.map(draft => draft.id), [assigned.payload.assignment.draftProjectId]);

  const refused = await callOwner({
    method: 'POST',
    path: `/projects/${copy.id}/promote`,
    body: { officialBaseRevision: 1, draftBaseRevision: 1 },
  });
  assert.equal(refused.response.status, 403);
  const untouched = await call(fixture.store, { path: `/projects/${fixture.official.id}` });
  assert.equal(untouched.payload.project.revision, 1);

  const removed = await callOwner({
    method: 'DELETE',
    path: `/projects/${fixture.official.id}`,
    body: { baseRevision: 1, confirmation: 'DELETE' },
  });
  assert.equal(removed.response.status, 200);
  assert.equal((await call(fixture.store, { path: '/projects' })).payload.projects.length, 0);
  assert.equal((await call(fixture.store, { path: `/projects/${fixture.official.id}` })).response.status, 404);

  const mine = await call(fixture.store, {
    identity: fixture.identities['customer-one'], accountStore: fixture.accountStore, path: '/projects',
  });
  assert.deepEqual(mine.payload.projects.map(project => project.id), [copy.id]);
  const opened = await call(fixture.store, {
    identity: fixture.identities['customer-one'], accountStore: fixture.accountStore, path: `/projects/${copy.id}`,
  });
  assert.equal(opened.response.status, 200);
  // The assigned (not share-born) draft went with the original.
  const theirs = await call(fixture.store, {
    identity: fixture.identities['customer-two'], accountStore: fixture.accountStore, path: '/projects',
  });
  assert.deepEqual(theirs.payload.projects, []);
  assert.equal((await redeem(fixture, token, 'customer-two')).response.status, 404);
});

test('a project has at most 20 active share links', async () => {
  const fixture = await createSharedFixture();
  const made = [];
  for (let index = 0; index < 20; index += 1) {
    const created = await shareProject(fixture);
    assert.equal(created.response.status, 201);
    made.push(created.payload.share.id);
  }
  const over = await shareProject(fixture);
  assert.equal(over.response.status, 409);
  assert.equal(over.payload.error.code, 'share_limit');
  const revoked = await call(fixture.store, {
    method: 'DELETE', path: `/projects/${fixture.official.id}/shares/${made[0]}`, body: {},
  });
  assert.equal(revoked.response.status, 200);
  assert.equal((await shareProject(fixture)).response.status, 201);
});
