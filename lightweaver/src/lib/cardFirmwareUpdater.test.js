import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FIRMWARE_UPDATE_CHUNK_BYTES,
  FIRMWARE_UPDATE_SESSION_KEY,
  USB_FIRMWARE_RECOVERY_PREFIX,
  beginUsbFirmwareUpdateSession,
  clearFirmwareUpdateSession,
  clearFirmwareUpdateSessionIfMatches,
  correlateFirmwareUpdateRecovery,
  correlateFirmwareUpdateReconnect,
  correlateKeptUsbFirmware,
  createCardFirmwareUpdater,
  hasPendingUsbFirmwareRecovery,
  readFirmwareUpdateSession,
  readFirmwareUpdateStatus,
  saveFirmwareUpdateSession,
  withUsbFirmwareRecoveryLock,
} from './cardFirmwareUpdater.js';

const CARD_ID = 'lw-b0fe81f61b44';
const OLD_BOOT = 'boot-old';
const OLD_HEAD = 'a'.repeat(64);
const OLD_FINGERPRINT = 'b'.repeat(64);
const TARGET_BUILD = 'c'.repeat(40);
const TICKET_DIGEST = 'd'.repeat(64);

function memoryStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] || null,
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

function usbRecoveryInput(overrides = {}) {
  return {
    cardId: CARD_ID, previousBootId: OLD_BOOT, expectedProjectHead: OLD_HEAD,
    expectedProjectFingerprint: OLD_FINGERPRINT, targetFirmwareVersion: '1.2.0',
    targetBuildId: TARGET_BUILD, targetBuildNumber: 1300, ticketSha256: TICKET_DIGEST,
    ...overrides,
  };
}

function memoryLocks() {
  const held = new Set();
  return {
    async request(key, options, work) {
      assert.equal(options.ifAvailable, true);
      if (held.has(key)) return work(null);
      held.add(key);
      try { return await work({ name: key }); }
      finally { held.delete(key); }
    },
  };
}

function beginTestUsbRecovery(input, options, locks = memoryLocks()) {
  return withUsbFirmwareRecoveryLock(input.cardId, lock => beginUsbFirmwareUpdateSession(input, { ...options, lock }), { locks });
}

function clearTestUsbRecovery(session, options, locks = memoryLocks()) {
  return withUsbFirmwareRecoveryLock(session.cardId, lock => clearFirmwareUpdateSessionIfMatches(session, { ...options, lock }), { locks });
}

function release(byteLength = FIRMWARE_UPDATE_CHUNK_BYTES + 7) {
  return {
    manifest: { firmwareVersion: '1.2.0', buildId: TARGET_BUILD, buildNumber: 1300 },
    ticket: { image: { size: byteLength, sha256: 'e'.repeat(64) } },
    ticketBytes: new Uint8Array([1, 2, 3]),
    ticketSignature: new Uint8Array(64).fill(4),
    ticketSha256: TICKET_DIGEST,
    imageBytes: new Uint8Array(byteLength).fill(9),
  };
}

function authority(calls, responses = {}) {
  return {
    connected: true,
    cardId: CARD_ID,
    bootId: OLD_BOOT,
    ownerSessionId: 'owner-session',
    operationGeneration: 8,
    projectHead: OLD_HEAD,
    ownerCapability: 'owner-capability-secret',
    ownerCapabilityExpectedHead: OLD_HEAD,
    revoked: false,
    async request(path, init = {}) {
      calls.push({ path, init });
      const response = responses[path] || responses[path.split('?')[0]];
      return response?.shift?.() || response || { ok: true };
    },
    watch() { return () => {}; },
  };
}

test('Wi-Fi updater binds preflight and monotonic 32 KiB chunks to exact authority and release', async () => {
  const calls = [];
  const progress = [];
  const updater = createCardFirmwareUpdater({
    authority: authority(calls, {
      '/api/update/preflight': { ok: true, chunkSize: FIRMWARE_UPDATE_CHUNK_BYTES },
      '/api/update/begin': { ok: true, leaseId: 'update-1', receivedBytes: 0 },
      '/api/update/chunk': [{ ok: true, receivedBytes: FIRMWARE_UPDATE_CHUNK_BYTES }, { ok: true, receivedBytes: FIRMWARE_UPDATE_CHUNK_BYTES + 7 }],
    }),
    release: release(),
    physicalConfirmation: 'owner-confirmed-physical-control',
    onProgress: event => progress.push(event),
  });

  await updater.preflight();
  await updater.begin();
  await updater.send();

  assert.deepEqual(calls.map(call => call.path.split('?')[0]), [
    '/api/update/preflight', '/api/update/begin', '/api/update/chunk', '/api/update/chunk',
  ]);
  assert.ok(calls.every(({ init }) => init.signal instanceof AbortSignal));
  const preflight = calls[0].init.body;
  assert.deepEqual({
    cardId: preflight.cardId,
    bootId: preflight.bootId,
    ownerSessionId: preflight.ownerSessionId,
    operationGeneration: preflight.operationGeneration,
    expectedProjectHead: preflight.expectedProjectHead,
    releaseBuildId: preflight.releaseBuildId,
    ticketSha256: preflight.ticketSha256,
  }, {
    cardId: CARD_ID,
    bootId: OLD_BOOT,
    ownerSessionId: 'owner-session',
    operationGeneration: 8,
    expectedProjectHead: OLD_HEAD,
    releaseBuildId: TARGET_BUILD,
    ticketSha256: TICKET_DIGEST,
  });
  assert.equal(preflight.capability, 'owner-capability-secret');
  assert.equal(preflight.physicalConfirmationNonce, 'owner-confirmed-physical-control');
  assert.equal(Buffer.from(preflight.ticket, 'base64').byteLength, 3);
  assert.match(preflight.signature, /^[A-Za-z0-9_-]{86}$/);
  assert.deepEqual(calls.slice(2).map(call => ({
    sequence: call.init.body.sequence,
    offset: call.init.body.offset,
    bytes: Buffer.from(call.init.body.data, 'base64').byteLength,
  })), [
    { sequence: 1, offset: 0, bytes: FIRMWARE_UPDATE_CHUNK_BYTES },
    { sequence: 2, offset: FIRMWARE_UPDATE_CHUNK_BYTES, bytes: 7 },
  ]);
  assert.equal(progress.at(-1).acknowledgedBytes, FIRMWARE_UPDATE_CHUNK_BYTES + 7);
});

test('software grant is consumed once and only its update capability authorizes later mutations', async () => {
  const calls = [];
  const softwareAuthority = {
    ...authority(calls, {
      '/api/update/preflight': { ok: true, updateCapability: 'update-only-secret' },
      '/api/update/begin': { ok: true, leaseId: 'update-1', receivedBytes: 0 },
      '/api/update/chunk': { ok: true, receivedBytes: 8 },
      '/api/update/commit': { ok: true },
    }),
    ownerCapability: '',
    ownerCapabilityExpectedHead: null,
  };
  const updater = createCardFirmwareUpdater({
    authority: softwareAuthority,
    release: release(8),
    softwareGrant: { grantPayload: '{"exact":"card-challenge"}', grantSignature: 'A'.repeat(86) },
  });

  await updater.preflight();
  await updater.begin();
  await updater.send();
  await updater.commit();
  assert.equal(updater.phase, 'restarting');

  assert.equal(calls[0].init.body.grantPayload, '{"exact":"card-challenge"}');
  assert.equal(calls[0].init.body.grantSignature, 'A'.repeat(86));
  assert.equal(calls[0].init.body.updateCapability, undefined);
  for (const call of calls.slice(1)) {
    assert.equal(call.init.body.updateCapability, 'update-only-secret');
    assert.equal(call.init.body.grantPayload, undefined);
    assert.equal(call.init.body.grantSignature, undefined);
    assert.equal(call.init.body.capability, '');
    assert.equal(call.init.body.physicalConfirmationNonce, '');
  }
});

async function updateReadyToCommit(commitResponse) {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) || null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  const calls = [];
  const card = authority(calls, {
    '/api/update/begin': { ok: true, leaseId: 'update-1', receivedBytes: 0 },
    '/api/update/chunk': { ok: true, receivedBytes: 8 },
  });
  const request = card.request;
  card.request = (path, init) => {
    if (path === '/api/update/commit') {
      calls.push({ path, init });
      return commitResponse({ init, storage });
    }
    return request(path, init);
  };
  const updater = createCardFirmwareUpdater({
    authority: card, release: release(8), physicalConfirmation: 'owner-confirmation', storage,
  });
  await updater.preflight();
  await updater.begin();
  await updater.send();
  return { updater, storage, calls, card };
}

test('an elapsed chunk deadline takes precedence over a generic fetch error', async context => {
  let deadline;
  context.mock.method(AbortSignal, 'timeout', () => {
    deadline = new AbortController();
    return deadline.signal;
  });
  let saved;
  const storage = {
    getItem: () => saved,
    setItem: (_key, value) => { saved = value; },
  };
  const card = authority([], { '/api/update/begin': { ok: true, leaseId: 'update-1' } });
  const request = card.request;
  card.request = (path, init) => {
    if (path !== '/api/update/chunk') return request(path, init);
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    throw new TypeError('Failed to fetch');
  };
  const updater = createCardFirmwareUpdater({
    authority: card, release: release(8), physicalConfirmation: 'owner-confirmation', storage,
  });
  await updater.preflight();
  await updater.begin();
  await assert.rejects(updater.send(), /the card stopped responding/i);
  assert.equal(readFirmwareUpdateSession({ storage }).transferFailure, 'timeout');
});

test('Wi-Fi commit saves verification evidence before dispatch and advances after an acknowledgement', async () => {
  const { updater, storage } = await updateReadyToCommit(async ({ init, storage }) => {
    assert.ok(init.signal instanceof AbortSignal);
    const session = readFirmwareUpdateSession({ storage });
    assert.equal(session.phase, 'commit-pending');
    assert.equal(session.acknowledgedBytes, 8);
    return { ok: true };
  });
  await updater.commit();
  assert.equal(readFirmwareUpdateSession({ storage }).phase, 'restarting');
});

test('losing a Wi-Fi commit response leaves a durable read-only recovery and cannot replay the commit', async () => {
  const { updater, storage, calls } = await updateReadyToCommit(async () => {
    throw new DOMException('Timed out', 'TimeoutError');
  });
  await assert.rejects(updater.commit(), { code: 'wifi-commit-verification-unknown' });
  assert.equal(readFirmwareUpdateSession({ storage }).phase, 'commit-pending');
  await assert.rejects(updater.commit());
  assert.equal(calls.filter(call => call.path === '/api/update/commit').length, 1);
});

test('an unreadable commit response stays uncertain while an explicit card refusal remains actionable', async () => {
  const ambiguous = await updateReadyToCommit(async () => ({}));
  await assert.rejects(ambiguous.updater.commit(), { code: 'wifi-commit-verification-unknown' });
  assert.equal(readFirmwareUpdateSession({ storage: ambiguous.storage }).phase, 'commit-pending');

  const refused = await updateReadyToCommit(async () => {
    throw Object.assign(new Error('image digest mismatch'), {
      reason: 'http', status: 409, details: { ok: false, error: 'digest-mismatch' },
    });
  });
  await assert.rejects(refused.updater.commit(), /image digest mismatch/);
  assert.equal(readFirmwareUpdateSession({ storage: refused.storage }).phase, 'commit-rejected');
});

test('a late commit result leaves cleared or replaced update recovery alone', async () => {
  const refusal = { ok: false, error: 'digest-mismatch', detail: 'image digest mismatch' };
  for (const response of [{ ok: true }, refusal]) {
    for (const replacement of [null, { mode: 'usb' }, { ticketSha256: 'f'.repeat(64) }, { phase: 'restarting' }]) {
      let expected;
      const { updater, storage } = await updateReadyToCommit(async ({ storage }) => {
        const pending = readFirmwareUpdateSession({ storage });
        expected = replacement
          ? saveFirmwareUpdateSession({ ...pending, ...replacement }, { storage })
          : null;
        if (!replacement) clearFirmwareUpdateSession({ storage });
        return response;
      });
      if (response.ok) await updater.commit();
      else await assert.rejects(updater.commit(), /image digest mismatch/);
      assert.deepEqual(readFirmwareUpdateSession({ storage }), expected);
    }
  }
});

test('a late card status read cannot recreate firmware recovery after it was cleared', async () => {
  const { updater, storage, card } = await updateReadyToCommit(async () => ({ ok: true }));
  await updater.commit();
  let reply;
  card.request = (_path, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    return new Promise(resolve => { reply = resolve; });
  };
  const reading = updater.readStatus();
  clearFirmwareUpdateSession({ storage });
  reply?.({ ok: true, phase: 'pending-reboot', receivedBytes: 8 });
  await reading;
  assert.equal(readFirmwareUpdateSession({ storage }), null);
});

test('only explicit same-boot failure evidence can unlock an uncertain Wi-Fi commit', async () => {
  const { updater, storage } = await updateReadyToCommit(async () => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(updater.commit(), { code: 'wifi-commit-verification-unknown' });
  const session = readFirmwareUpdateSession({ storage });
  const readiness = { cardId: CARD_ID, bootId: OLD_BOOT, projectHead: OLD_HEAD };
  const failure = {
    phase: 'failed', expectedBuildId: TARGET_BUILD, lastError: 'image digest mismatch',
    receivedBytes: 0, pendingSlot: '', rebootCorrelation: '',
  };
  assert.deepEqual(correlateFirmwareUpdateRecovery(session, failure, readiness), {
    ok: false, terminal: true, phase: 'commit-rejected', reason: 'image digest mismatch',
  });
  for (const changes of [
    { phase: 'receiving' }, { expectedBuildId: 'f'.repeat(40) }, { lastError: '' },
    { receivedBytes: '0' }, { receivedBytes: 8 }, { pendingSlot: 'ota_1' },
    { pendingSlot: undefined }, { rebootCorrelation: 'reboot-1' }, { rebootCorrelation: undefined },
  ]) {
    assert.equal(correlateFirmwareUpdateRecovery(session, { ...failure, ...changes }, readiness).terminal, false);
  }
  for (const changes of [
    { cardId: 'lw-wrong' }, { bootId: 'boot-other' }, { projectHead: 'f'.repeat(64) },
  ]) {
    assert.notEqual(correlateFirmwareUpdateRecovery(session, failure, { ...readiness, ...changes }).phase, 'commit-rejected');
  }
  const withFingerprint = { ...session, expectedProjectFingerprint: OLD_FINGERPRINT };
  assert.equal(correlateFirmwareUpdateRecovery(withFingerprint, failure, readiness).terminal, false);
  assert.equal(correlateFirmwareUpdateRecovery(withFingerprint, failure, {
    ...readiness, projectFingerprint: OLD_FINGERPRINT,
  }).phase, 'commit-rejected');
  for (const otherSession of [{ ...session, mode: 'usb' }, { ...session, phase: 'restarting' }]) {
    assert.equal(correlateFirmwareUpdateRecovery(otherSession, failure, readiness).terminal, false);
  }
});

test('reload state is redacted and reconnect succeeds only for same card, new boot, target build, and unchanged project', async () => {
  const storage = new Map();
  const storageAdapter = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  const updater = createCardFirmwareUpdater({
    authority: authority([]), release: release(8),
    physicalConfirmation: 'owner-confirmed-physical-control', storage: storageAdapter,
    projectFingerprint: OLD_FINGERPRINT,
  });
  await updater.preflight();
  const persisted = readFirmwareUpdateSession({ storage: storageAdapter });
  assert.deepEqual(persisted, {
    version: 1,
    cardId: CARD_ID,
    previousBootId: OLD_BOOT,
    expectedProjectHead: OLD_HEAD,
    expectedProjectFingerprint: OLD_FINGERPRINT,
    targetFirmwareVersion: '1.2.0',
    targetBuildId: TARGET_BUILD,
    targetBuildNumber: 1300,
    ticketSha256: TICKET_DIGEST,
    phase: 'preflight',
    acknowledgedBytes: 0,
  });
  assert.doesNotMatch(JSON.stringify(persisted), /owner-capability-secret|owner-session/);

  const status = {
    cardId: CARD_ID, bootId: 'boot-new', firmwareVersion: '1.2.0', buildId: TARGET_BUILD,
    projectHead: OLD_HEAD, projectFingerprint: OLD_FINGERPRINT,
  };
  assert.equal(correlateFirmwareUpdateReconnect(persisted, status).ok, true);
  assert.equal(correlateFirmwareUpdateReconnect(persisted, { ...status, cardId: 'lw-wrong' }).reason, 'wrong-card');
  assert.equal(correlateFirmwareUpdateReconnect(persisted, { ...status, bootId: OLD_BOOT }).reason, 'boot-unchanged');
  assert.equal(correlateFirmwareUpdateReconnect(persisted, { ...status, projectHead: 'f'.repeat(64) }).reason, 'project-changed');
});

test('reload recovery distinguishes probation, valid, and rollback without weakening exact-card correlation', () => {
  const session = {
    version: 1, cardId: CARD_ID, previousBootId: OLD_BOOT,
    expectedProjectHead: OLD_HEAD, expectedProjectFingerprint: OLD_FINGERPRINT,
    targetFirmwareVersion: '1.2.0', targetBuildId: TARGET_BUILD, targetBuildNumber: 1300,
    ticketSha256: TICKET_DIGEST, phase: 'restarting', acknowledgedBytes: 8,
  };
  const readiness = {
    cardId: CARD_ID, bootId: 'boot-new', firmwareVersion: '1.2.0', buildId: TARGET_BUILD,
    projectHead: OLD_HEAD, projectFingerprint: OLD_FINGERPRINT,
    capabilities: { firmwareUpdate: { version: 1, network: true } },
  };
  assert.deepEqual(
    correlateFirmwareUpdateRecovery(session, { phase: 'probation', expectedBuildId: TARGET_BUILD }, readiness),
    { ok: false, terminal: false, phase: 'probation', reason: '' },
  );
  assert.deepEqual(
    correlateFirmwareUpdateRecovery(session, { phase: 'valid', expectedBuildId: TARGET_BUILD }, readiness),
    { ok: true, terminal: true, phase: 'valid', reason: '' },
  );
  assert.deepEqual(
    correlateFirmwareUpdateRecovery(session, {
      phase: 'rolled-back', rollbackReason: 'boot-health-failed', restoredBuildNumber: 1201,
    }, {
      ...readiness, firmwareVersion: '1.1.1', buildId: '1'.repeat(40), buildNumber: 1198,
    }),
    { ok: false, terminal: true, phase: 'rolled-back', reason: 'boot-health-failed', restoredBuildNumber: 1201 },
  );
  assert.equal(correlateFirmwareUpdateRecovery(session, { phase: 'valid' }, {
    ...readiness, projectFingerprint: 'f'.repeat(64),
  }).reason, 'project-changed');

  // Measured on card lw-b0fe81f61b44 on 2026-11-19: after a USB flash to the
  // signed build 2464 the card was on that exact build, ready and playing, and
  // /api/update/status still answered `rolled-back` with reason
  // `new-slot-rollback-detected` and restoredBuildNumber 2464 — an older
  // update's record, kept in memory that survives restarts. A card on the
  // target build has not rolled this update back.
  const staleRollback = {
    phase: 'rolled-back', rollbackReason: 'new-slot-rollback-detected', restoredBuildNumber: 1300,
  };
  const healthy = {
    ...readiness, buildNumber: 1300, runtimePhase: 'ready', knownGoodProject: true,
    commandReady: true, outputReady: true, playbackReady: true,
  };
  assert.deepEqual(
    correlateFirmwareUpdateRecovery({ ...session, mode: 'usb', previousBootId: '' }, staleRollback, healthy),
    { ok: true, terminal: true, phase: 'valid', reason: '', evidence: 'runtime-known-good' },
    'a USB update that landed on the target build is not failed by an older rollback record',
  );
  assert.deepEqual(
    correlateFirmwareUpdateRecovery(session, staleRollback, healthy),
    { ok: true, terminal: true, phase: 'valid', reason: '', evidence: 'runtime-known-good' },
  );
  // The stale record earns no free pass: the card must still prove it is well.
  assert.equal(
    correlateFirmwareUpdateRecovery(session, staleRollback, { ...healthy, outputReady: false }).reason,
    'runtime-not-known-good',
  );
  assert.equal(correlateFirmwareUpdateRecovery(session, { phase: 'valid' }, {
    ...readiness, capabilities: { firmwareUpdate: { version: 1, network: false } },
  }).reason, 'update-capability-missing');
});

test('reload recovery accepts idle or missing update status only with complete runtime-known-good evidence', () => {
  const session = {
    version: 1, cardId: CARD_ID, previousBootId: OLD_BOOT,
    expectedProjectHead: OLD_HEAD, expectedProjectFingerprint: OLD_FINGERPRINT,
    targetFirmwareVersion: '1.2.0', targetBuildId: TARGET_BUILD, targetBuildNumber: 1300,
    ticketSha256: TICKET_DIGEST, phase: 'restarting', acknowledgedBytes: 8,
  };
  const runtimeKnownGood = {
    cardId: CARD_ID, bootId: 'boot-new', firmwareVersion: '1.2.0', buildId: TARGET_BUILD,
    projectHead: OLD_HEAD, projectFingerprint: OLD_FINGERPRINT,
    runtimePhase: 'ready', knownGoodProject: true, commandReady: true,
    outputReady: true, playbackReady: true, provisionalSetup: false,
  };
  const accepted = {
    ok: true, terminal: true, phase: 'valid', reason: '', evidence: 'runtime-known-good',
  };

  assert.deepEqual(correlateFirmwareUpdateRecovery(session, { phase: 'idle' }, runtimeKnownGood), accepted);
  assert.deepEqual(correlateFirmwareUpdateRecovery(session, {}, {
    ...runtimeKnownGood, provisionalSetup: undefined,
  }), accepted);

  for (const [field, value] of [
    ['runtimePhase', 'recovering'],
    ['knownGoodProject', false],
    ['commandReady', false],
    ['outputReady', false],
    ['playbackReady', false],
    ['provisionalSetup', true],
  ]) {
    assert.equal(
      correlateFirmwareUpdateRecovery(session, { phase: 'idle' }, {
        ...runtimeKnownGood, [field]: value,
      }).reason,
      'runtime-not-known-good',
      `${field} must remain part of the runtime-known-good gate`,
    );
  }
  assert.equal(
    correlateFirmwareUpdateRecovery(session, {}, { ...runtimeKnownGood, playbackReady: undefined }).reason,
    'runtime-not-known-good',
  );
});

test('a session that preserved no project accepts the exact target readback the card can actually report', () => {
  // A USB bootstrap writes the image with esptool and resets the chip, so no OTA
  // handoff record is ever armed and /api/update/status reads back `idle` on the
  // first boot. That is the ONLY status such a card can report, so the strict
  // runtime health proof — which exists to show a PRESERVED project survived —
  // has nothing to prove and must not be what decides the update failed.
  const bootstrapped = {
    version: 1, mode: 'usb', cardId: CARD_ID, previousBootId: '',
    expectedProjectHead: '', expectedProjectFingerprint: '',
    targetFirmwareVersion: '1.2.0', targetBuildId: TARGET_BUILD, targetBuildNumber: 1300,
    ticketSha256: TICKET_DIGEST, phase: 'restarting', acknowledgedBytes: 8,
  };
  // Exactly the envelope a freshly bootstrapped, not-yet-commissioned card sends:
  // no wiring, so no commandReady/outputReady/playbackReady claim at all.
  const bareReadback = {
    cardId: CARD_ID, bootId: 'boot-after-usb', firmwareVersion: '1.2.0', buildId: TARGET_BUILD,
    capabilities: { firmwareUpdate: { version: 1, network: true } },
  };

  assert.deepEqual(correlateFirmwareUpdateRecovery(bootstrapped, { phase: 'idle' }, bareReadback), {
    ok: true, terminal: true, phase: 'valid', reason: '', evidence: 'exact-target-readback',
  });
  assert.deepEqual(correlateFirmwareUpdateRecovery(bootstrapped, {}, bareReadback), {
    ok: true, terminal: true, phase: 'valid', reason: '', evidence: 'exact-target-readback',
  });

  // The identity and target proofs are untouched by the relaxation.
  assert.equal(
    correlateFirmwareUpdateRecovery(bootstrapped, { phase: 'idle' }, {
      ...bareReadback, buildId: 'e'.repeat(40),
    }).reason,
    'target-mismatch',
  );

  // A session that DID promise to preserve a project keeps the strict gate.
  const preserving = {
    ...bootstrapped, mode: 'network', previousBootId: OLD_BOOT, expectedProjectHead: OLD_HEAD,
  };
  assert.equal(
    correlateFirmwareUpdateRecovery(preserving, { phase: 'idle' }, {
      ...bareReadback, projectHead: OLD_HEAD,
    }).reason,
    'runtime-not-known-good',
  );
});

test('blank-card Wi-Fi update binds an exact empty project head without treating it as a wildcard', async () => {
  const storage = new Map();
  const storageAdapter = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  const blankAuthority = {
    ...authority([]),
    projectHead: '',
    ownerCapabilityExpectedHead: '',
  };
  const updater = createCardFirmwareUpdater({
    authority: blankAuthority,
    release: release(8),
    physicalConfirmation: 'owner-confirmed-physical-control',
    storage: storageAdapter,
  });

  await updater.preflight();
  const session = readFirmwareUpdateSession({ storage: storageAdapter });
  assert.equal(session.expectedProjectHead, '');
  const readiness = {
    cardId: CARD_ID,
    bootId: 'boot-new',
    firmwareVersion: '1.2.0',
    buildId: TARGET_BUILD,
    projectHead: '',
    capabilities: { firmwareUpdate: { version: 1, network: true } },
  };
  assert.equal(correlateFirmwareUpdateRecovery(session, { phase: 'valid' }, readiness).ok, true);
  assert.equal(correlateFirmwareUpdateRecovery(session, { phase: 'valid' }, {
    ...readiness,
    projectHead: 'f'.repeat(64),
  }).reason, 'project-changed');
  assert.throws(() => createCardFirmwareUpdater({
    authority: { ...blankAuthority, projectHead: 'not-a-project-head', ownerCapabilityExpectedHead: 'not-a-project-head' },
    release: release(8),
    physicalConfirmation: 'owner-confirmed-physical-control',
  }), /exact-card update authorization/i);
});

test('Wi-Fi updater rejects a zero operation generation before any card mutation', () => {
  const calls = [];
  assert.throws(() => createCardFirmwareUpdater({
    authority: { ...authority(calls), operationGeneration: 0 },
    release: release(8),
    physicalConfirmation: 'owner-confirmed-physical-control',
  }), /exact-card update authorization/i);
  assert.deepEqual(calls, []);
});

test('USB bootstrap can save the same redacted correlation envelope without update authority secrets', () => {
  const storage = new Map();
  const storageAdapter = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
  };
  const saved = saveFirmwareUpdateSession({
    cardId: CARD_ID, previousBootId: OLD_BOOT, expectedProjectHead: OLD_HEAD,
    expectedProjectFingerprint: OLD_FINGERPRINT, targetFirmwareVersion: '1.2.0',
    targetBuildId: TARGET_BUILD, targetBuildNumber: 1300, ticketSha256: TICKET_DIGEST,
    phase: 'restarting', acknowledgedBytes: 8,
  }, { storage: storageAdapter });
  assert.equal(saved.cardId, CARD_ID);
  assert.deepEqual(readFirmwareUpdateSession({ storage: storageAdapter }), saved);
  assert.doesNotMatch(storage.get('lw_firmware_update_session_v1'), /capability|ownerSession/i);
});

test('USB update session saves only a same-session Wi-Fi attempt identity and no credentials', () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
  const base = saveFirmwareUpdateSession({
    mode: 'usb', cardId: CARD_ID, previousBootId: OLD_BOOT,
    expectedProjectHead: '', expectedProjectFingerprint: '',
    targetFirmwareVersion: '1.2.0', targetBuildId: TARGET_BUILD,
    targetBuildNumber: 1300, ticketSha256: TICKET_DIGEST,
    phase: 'restarting', acknowledgedBytes: 8,
  }, { storage });
  assert.equal(base.usbWifiAttempt, undefined);
  const attempt = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', bootId: 'boot-after-update', generation: null,
    ssid: 'Gallery', password: 'secret123' };
  const saved = saveFirmwareUpdateSession({ ...base, usbWifiAttempt: attempt, password: 'secret123' }, { storage });
  assert.deepEqual(saved.usbWifiAttempt, {
    id: attempt.id, bootId: attempt.bootId, generation: null,
  });
  assert.deepEqual(readFirmwareUpdateSession({ storage }), saved);
  assert.doesNotMatch(values.get(FIRMWARE_UPDATE_SESSION_KEY), /Gallery|secret123|ssid|password/);

  assert.throws(() => saveFirmwareUpdateSession({ ...base, cardId: 'lw-wrong', usbWifiAttempt: attempt }, { storage }),
    /same firmware update session/i);
  assert.throws(() => saveFirmwareUpdateSession({ ...base, targetBuildId: 'f'.repeat(40), usbWifiAttempt: attempt }, { storage }),
    /same firmware update session/i);
  assert.throws(() => saveFirmwareUpdateSession({ ...base, targetBuildNumber: 1301, usbWifiAttempt: attempt }, { storage }),
    /same firmware update session/i);
  assert.deepEqual(readFirmwareUpdateSession({ storage }), saved);
});

test('malformed USB Wi-Fi attempts are dropped without invalidating an older update session', () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
  const base = saveFirmwareUpdateSession({
    mode: 'usb', cardId: CARD_ID, previousBootId: '', expectedProjectHead: '',
    expectedProjectFingerprint: '', targetFirmwareVersion: '1.2.0',
    targetBuildId: TARGET_BUILD, targetBuildNumber: 1300,
    ticketSha256: TICKET_DIGEST, phase: 'restarting', acknowledgedBytes: 8,
  }, { storage });
  for (const attempt of [
    { id: 'wrong', bootId: 'boot', generation: null },
    { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', bootId: '', generation: null },
    { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', bootId: 'boot', generation: 0 },
  ]) {
    values.set(FIRMWARE_UPDATE_SESSION_KEY, JSON.stringify({ ...base, usbWifiAttempt: attempt }));
    assert.equal(readFirmwareUpdateSession({ storage }).usbWifiAttempt, undefined);
  }
});

test('correlated recovery cannot clear a newer firmware session', () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const first = saveFirmwareUpdateSession({
    cardId: CARD_ID, previousBootId: OLD_BOOT, expectedProjectHead: OLD_HEAD,
    expectedProjectFingerprint: OLD_FINGERPRINT, targetFirmwareVersion: '1.2.0',
    targetBuildId: TARGET_BUILD, targetBuildNumber: 1300, ticketSha256: TICKET_DIGEST,
    phase: 'pending-reboot', acknowledgedBytes: 8,
  }, { storage });
  const resigned = saveFirmwareUpdateSession({
    ...first, ticketSha256: 'f'.repeat(64),
  }, { storage });
  assert.equal(clearFirmwareUpdateSessionIfMatches(first, { storage }), false);
  assert.deepEqual(readFirmwareUpdateSession({ storage }), resigned);
  const newer = saveFirmwareUpdateSession({
    ...first,
    previousBootId: 'boot-newer-session',
    targetFirmwareVersion: '1.3.0',
    targetBuildId: 'f'.repeat(40),
    targetBuildNumber: 1301,
    phase: 'preflight',
  }, { storage });

  assert.equal(clearFirmwareUpdateSessionIfMatches(first, { storage }), false);
  assert.deepEqual(readFirmwareUpdateSession({ storage }), newer);
  assert.equal(clearFirmwareUpdateSessionIfMatches(newer, { storage }), true);
  assert.equal(readFirmwareUpdateSession({ storage }), null);
});

test('a no-LAN old card can resume USB correlation without inventing prior boot or project evidence', () => {
  const storage = new Map();
  const storageAdapter = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
  };
  const session = saveFirmwareUpdateSession({
    mode: 'usb', cardId: CARD_ID, previousBootId: '', expectedProjectHead: '',
    expectedProjectFingerprint: '', targetFirmwareVersion: '1.2.0',
    targetBuildId: TARGET_BUILD, targetBuildNumber: 1300, ticketSha256: TICKET_DIGEST,
    phase: 'restarting', acknowledgedBytes: 8,
  }, { storage: storageAdapter });
  assert.equal(session.mode, 'usb');
  assert.equal(session.previousBootId, '');
  assert.equal(session.expectedProjectHead, '');
  assert.deepEqual(correlateFirmwareUpdateRecovery(session, { phase: 'valid' }, {
    cardId: CARD_ID, bootId: 'boot-after-usb', firmwareVersion: '1.2.0', buildId: TARGET_BUILD,
    capabilities: { firmwareUpdate: { version: 1, network: true } },
  }), { ok: true, terminal: true, phase: 'valid', reason: '' });
});

test('an uncertain USB transfer needs the exact running build number, boot, and preserved project', () => {
  const session = {
    version: 1, mode: 'usb', cardId: CARD_ID, previousBootId: OLD_BOOT,
    expectedProjectHead: '', expectedProjectFingerprint: OLD_FINGERPRINT,
    targetFirmwareVersion: '1.2.0', targetBuildId: TARGET_BUILD, targetBuildNumber: 1300,
    ticketSha256: TICKET_DIGEST, phase: 'verification-unknown',
  };
  const runtime = {
    cardId: CARD_ID, bootId: 'boot-after-usb', firmwareVersion: '1.2.0',
    buildId: TARGET_BUILD, buildNumber: 1300, projectFingerprint: OLD_FINGERPRINT,
  };
  const idle = { phase: 'idle' };
  assert.equal(correlateFirmwareUpdateRecovery(session, idle, runtime).ok, true);
  for (const buildNumber of [undefined, 1301]) {
    assert.equal(correlateFirmwareUpdateRecovery(session, idle, { ...runtime, buildNumber }).reason, 'target-mismatch');
  }
  assert.equal(correlateFirmwareUpdateRecovery(session, idle, { ...runtime, bootId: OLD_BOOT }).reason, 'boot-unchanged');
  assert.equal(correlateFirmwareUpdateRecovery(session, idle, { ...runtime, projectFingerprint: 'f'.repeat(64) }).reason, 'project-changed');
});

test('a new tab reads only the USB warning, while Wi-Fi and provisioning authority remain tab-local', async () => {
  const recoveryStorage = memoryStorage();
  const storage = memoryStorage();
  const started = await beginTestUsbRecovery(usbRecoveryInput({
    capability: 'owner-secret', grantPayload: 'one-shot-grant', leaseId: 'lease-secret',
    ssid: 'Gallery', password: 'wifi-secret',
  }), { storage, recoveryStorage });
  const afterUsb = saveFirmwareUpdateSession({
    ...started, phase: 'restarting', acknowledgedBytes: 130,
    usbWifiAttempt: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', bootId: 'boot-new', generation: 1 },
  }, { storage, recoveryStorage });
  assert.deepEqual(readFirmwareUpdateSession({ storage, recoveryStorage }), afterUsb);

  const reopened = memoryStorage();
  const pending = readFirmwareUpdateSession({ storage: reopened, recoveryStorage, rememberedCardId: CARD_ID });
  assert.equal(pending.usbRecoveryId, started.usbRecoveryId);
  assert.equal(pending.phase, 'verification-unknown');
  assert.equal(pending.acknowledgedBytes, 0);
  assert.equal(pending.usbWifiAttempt, undefined);
  assert.equal(reopened.getItem(FIRMWARE_UPDATE_SESSION_KEY), null);
  assert.match(recoveryStorage.key(0), new RegExp(`^${USB_FIRMWARE_RECOVERY_PREFIX}`));
  assert.doesNotMatch(recoveryStorage.getItem(recoveryStorage.key(0)), /secret|grant|lease|ssid|password|usbWifiAttempt/i);

  saveFirmwareUpdateSession({ ...usbRecoveryInput(), phase: 'restarting' }, { storage: reopened, recoveryStorage });
  assert.equal(readFirmwareUpdateSession({ storage: reopened, recoveryStorage }).mode, undefined);
  assert.equal(recoveryStorage.length, 1);
  assert.equal(readFirmwareUpdateSession({ storage: memoryStorage(), recoveryStorage, rememberedCardId: CARD_ID }).mode, 'usb');
});

test('a resolved USB marker cannot be revived, replace a newer target, or clear another card', async () => {
  const recoveryStorage = memoryStorage();
  const originalTab = memoryStorage();
  const otherTab = memoryStorage();
  const exactTab = { storage: otherTab, recoveryStorage, rememberedCardId: CARD_ID };
  const first = await beginTestUsbRecovery(usbRecoveryInput(), { storage: originalTab, recoveryStorage });
  const other = await beginTestUsbRecovery(usbRecoveryInput({ cardId: 'lw-other-card' }), {
    storage: memoryStorage(), recoveryStorage,
  });
  assert.equal(readFirmwareUpdateSession(exactTab).usbRecoveryId, first.usbRecoveryId);
  assert.equal(readFirmwareUpdateSession({ ...exactTab, rememberedCardId: other.cardId }).usbRecoveryId, other.usbRecoveryId);
  assert.equal(readFirmwareUpdateSession({
    ...exactTab, storage: originalTab, rememberedCardId: other.cardId,
  }).usbRecoveryId, other.usbRecoveryId);
  assert.equal(readFirmwareUpdateSession({ ...exactTab, rememberedCardId: 'lw-another-card' }), null);
  assert.equal(await clearTestUsbRecovery({ ...first, cardId: other.cardId }, exactTab), false);
  assert.equal(await clearTestUsbRecovery({ ...first, ticketSha256: 'f'.repeat(64) }, exactTab), false);
  assert.equal(await clearTestUsbRecovery(first, exactTab), true);
  assert.equal(readFirmwareUpdateSession({ ...exactTab, storage: originalTab }), null);
  assert.throws(() => saveFirmwareUpdateSession({ ...first, phase: 'verification-unknown' }, {
    storage: originalTab, recoveryStorage,
  }), /already resolved or changed/i);

  const newer = await beginTestUsbRecovery(usbRecoveryInput({ targetBuildNumber: 1301 }), exactTab);
  assert.equal(await clearTestUsbRecovery(first, exactTab), false);
  assert.equal(readFirmwareUpdateSession(exactTab).usbRecoveryId, newer.usbRecoveryId);
  assert.equal(hasPendingUsbFirmwareRecovery(other.cardId, recoveryStorage), true);
  await assert.rejects(beginTestUsbRecovery(usbRecoveryInput(), exactTab), /still needs verification/i);
});

test('conflicting recovery markers cannot select an arbitrary target or permit a new USB transfer', async () => {
  const recoveryStorage = memoryStorage();
  const concurrentStorage = memoryStorage();
  const options = { storage: memoryStorage(), recoveryStorage, rememberedCardId: CARD_ID };
  await beginTestUsbRecovery(usbRecoveryInput(), options);
  await beginTestUsbRecovery(usbRecoveryInput({ targetBuildNumber: 1301 }), {
    storage: memoryStorage(), recoveryStorage: concurrentStorage,
  });
  recoveryStorage.setItem(concurrentStorage.key(0), concurrentStorage.getItem(concurrentStorage.key(0)));
  assert.equal(readFirmwareUpdateSession({ ...options, storage: memoryStorage() }), null);
  assert.equal(hasPendingUsbFirmwareRecovery(CARD_ID, recoveryStorage), true);
  await assert.rejects(beginTestUsbRecovery(usbRecoveryInput(), options), /still needs verification/i);
});

test('a live USB sender owns the marker until its lock ends', async () => {
  const locks = memoryLocks();
  const recoveryStorage = memoryStorage();
  const options = { storage: memoryStorage(), recoveryStorage };
  let ready;
  let release;
  let writerLock;
  const started = new Promise(resolve => { ready = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const sending = withUsbFirmwareRecoveryLock(CARD_ID, async lock => {
    writerLock = lock;
    ready(beginUsbFirmwareUpdateSession(usbRecoveryInput(), { ...options, lock }));
    await hold;
  }, { locks });
  const pending = await started;
  assert.equal(clearFirmwareUpdateSessionIfMatches(pending, options), false);
  await assert.rejects(clearTestUsbRecovery(pending, options, locks), /another Studio tab/i);
  await assert.rejects(withUsbFirmwareRecoveryLock(CARD_ID, () => assert.fail('missing ownership'), { locks: {} }), /cannot coordinate/i);
  assert.equal(hasPendingUsbFirmwareRecovery(CARD_ID, recoveryStorage), true);
  release();
  await sending;
  assert.equal(clearFirmwareUpdateSessionIfMatches(pending, { ...options, lock: writerLock }), false);
  assert.equal(await clearTestUsbRecovery(pending, options, locks), true);
});

test('explicit acknowledgement can retain an exact healthy previous boot without proving the transfer', async () => {
  const session = await beginTestUsbRecovery(usbRecoveryInput(), { storage: memoryStorage(), recoveryStorage: memoryStorage() });
  const status = {
    cardId: CARD_ID, bootId: 'boot-new', firmwareVersion: '1.1.9', buildId: '9'.repeat(40), buildNumber: 1286,
    projectHead: OLD_HEAD, projectFingerprint: OLD_FINGERPRINT, runtimePhase: 'ready',
    knownGoodProject: true, commandReady: true, outputReady: true, playbackReady: true,
  };
  assert.match(correlateKeptUsbFirmware(session, { phase: 'idle' }, status).buildId, /^9+$/);
  const unchangedBoot = { ...status, bootId: OLD_BOOT };
  assert.match(correlateKeptUsbFirmware(session, { phase: 'idle' }, unchangedBoot)?.buildId || '', /^9+$/);
  assert.equal(correlateFirmwareUpdateRecovery(session, { phase: 'idle' }, unchangedBoot).reason, 'boot-unchanged');
  assert.equal(correlateFirmwareUpdateRecovery(session, { phase: 'idle' }, {
    ...unchangedBoot, firmwareVersion: session.targetFirmwareVersion,
    buildId: session.targetBuildId, buildNumber: session.targetBuildNumber,
  }).reason, 'boot-unchanged');
  for (const mismatch of [
    { cardId: 'lw-other-card' }, { bootId: '' }, { projectFingerprint: 'f'.repeat(64) },
    { outputReady: false }, { buildId: TARGET_BUILD, firmwareVersion: session.targetFirmwareVersion },
  ]) assert.equal(correlateKeptUsbFirmware(session, { phase: 'idle' }, { ...status, ...mismatch }), null);
  assert.equal(correlateKeptUsbFirmware(session, { phase: 'probation' }, status), null);
});

test('a card refusal surfaces the reason the card actually sent, not a generic message', async () => {
  const calls = [];
  const updater = createCardFirmwareUpdater({
    authority: authority(calls, {
      // Exactly the envelope LightweaverFirmwareUpdate.cpp's sendUpdateError
      // sends for a 409: `ok`, `error`, and `detail` — never `message`.
      '/api/update/preflight': {
        ok: false, error: 'compatibility-rejected', detail: 'card holds a newer build than this update',
      },
    }),
    release: release(),
    physicalConfirmation: 'owner-confirmed-physical-control',
  });
  await assert.rejects(
    updater.preflight(),
    err => {
      assert.equal(err.message, 'card holds a newer build than this update');
      assert.equal(err.reason, 'compatibility-rejected');
      return true;
    },
  );
});

test('a card refusal falls back to projectRepositoryMessage when detail is absent', async () => {
  const calls = [];
  const updater = createCardFirmwareUpdater({
    authority: authority(calls, {
      '/api/update/preflight': {
        ok: false, error: 'concurrent-mutation', projectRepositoryMessage: 'project storage unreadable at boot',
      },
    }),
    release: release(),
    physicalConfirmation: 'owner-confirmed-physical-control',
  });
  await assert.rejects(
    updater.preflight(),
    err => {
      assert.equal(err.message, 'project storage unreadable at boot');
      return true;
    },
  );
});

test('a card refusal with no reason field at all keeps the generic fallback', async () => {
  const calls = [];
  const updater = createCardFirmwareUpdater({
    authority: authority(calls, {
      '/api/update/preflight': { ok: false, error: 'invalid-state' },
    }),
    release: release(),
    physicalConfirmation: 'owner-confirmed-physical-control',
  });
  await assert.rejects(
    updater.preflight(),
    err => {
      assert.equal(err.message, 'Card refused firmware update at /api/update/preflight.');
      assert.equal(err.reason, 'invalid-state');
      return true;
    },
  );
});

test('reload status is read through the real card route without restoring mutation authority', async () => {
  const calls = [];
  const status = await readFirmwareUpdateStatus({
    async request(path, init) { calls.push({ path, init }); return { ok: true, phase: 'probation' }; },
  });
  assert.equal(calls.length, 1);
  const { signal, ...init } = calls[0].init;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual({ path: calls[0].path, init }, { path: '/api/update/status', init: { method: 'GET' } });
  assert.equal(status.phase, 'probation');
});

test('the coordinator and status deadline can each abort the HTTP status read', async context => {
  let deadline;
  context.mock.method(AbortSignal, 'timeout', () => {
    deadline = new AbortController();
    return deadline.signal;
  });
  for (const abortFrom of ['coordinator', 'deadline']) {
    const coordinator = new AbortController();
    const status = readFirmwareUpdateStatus({
      async request(_path, { signal }) {
        assert.ok(signal instanceof AbortSignal);
        await new Promise((resolve, reject) => {
          queueMicrotask(() => {
            if (abortFrom === 'coordinator') coordinator.abort();
            else deadline.abort();
            resolve();
          });
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { ok: true };
      },
    }, { signal: coordinator.signal });
    await assert.rejects(status, { name: 'AbortError' });
  }
});

test('Wi-Fi updater: an old card needs the owner confirmation, a card that reports ownerNoTouch does not', async () => {
  const make = (readiness, physicalConfirmation) => {
    const calls = [];
    const card = { ...authority(calls, { '/api/update/preflight': { ok: true, chunkSize: FIRMWARE_UPDATE_CHUNK_BYTES } }), readiness };
    return { calls, updater: () => createCardFirmwareUpdater({ authority: card, release: release(), physicalConfirmation }) };
  };
  // Old card, no confirmation: refused before anything is sent.
  const oldWithout = make({ capabilities: {} }, '');
  assert.throws(oldWithout.updater, /exact-card update authorization is required/);
  // Old card with the confirmation: as before.
  const oldWith = make({ capabilities: {} }, 'owner-confirmed-physical-control');
  await oldWith.updater().preflight();
  assert.equal(oldWith.calls[0].init.body.physicalConfirmationNonce, 'owner-confirmed-physical-control');
  // A card that reports ownerNoTouch: no confirmation needed, none sent.
  const noTouch = make({ capabilities: { ownerNoTouch: 1 } }, '');
  await noTouch.updater().preflight();
  assert.equal(noTouch.calls[0].init.body.physicalConfirmationNonce, '');
  assert.equal(noTouch.calls[0].init.body.capability, 'owner-capability-secret');
});

// Bench card, 2026-12-04: Chrome paused local network access mid-upload, the
// chunk request failed with "Failed to fetch", and the whole update had to
// start again (and a cut-off body once restarted the card).
function flakyChunkCard({ failures = 1, statusAfter }) {
  const calls = [];
  const card = authority(calls, { '/api/update/begin': { ok: true, leaseId: 'update-1', receivedBytes: 0 } });
  let received = 0;
  let failuresLeft = failures;
  card.request = async (path, init = {}) => {
    calls.push({ path, init });
    if (path === '/api/update/begin') return { ok: true, leaseId: 'update-1', receivedBytes: 0 };
    if (path === '/api/update/status') return statusAfter({ received });
    if (path === '/api/update/chunk') {
      const size = Math.min(FIRMWARE_UPDATE_CHUNK_BYTES, FIRMWARE_UPDATE_CHUNK_BYTES + 7 - init.body.offset);
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        if (statusAfter.landsBeforeDrop) received = init.body.offset + size;
        throw new TypeError('Failed to fetch');
      }
      assert.equal(init.body.offset, received, 'a chunk is only ever sent at the offset the card expects');
      received = init.body.offset + size;
      return { ok: true, receivedBytes: received };
    }
    return { ok: true };
  };
  return { card, calls };
}

test('a dropped chunk connection is resent after the card says it did not land', async () => {
  const statusAfter = ({ received }) => ({ ok: true, phase: 'receiving', receivedBytes: received });
  const { card, calls } = flakyChunkCard({ failures: 2, statusAfter });
  const waits = [];
  const updater = createCardFirmwareUpdater({
    authority: card, release: release(), physicalConfirmation: 'owner-confirmation',
    storage: { getItem: () => null, setItem: () => {} }, sleep: async ms => { waits.push(ms); },
  });
  await updater.preflight();
  await updater.begin();
  assert.deepEqual(await updater.send(), { ok: true, receivedBytes: FIRMWARE_UPDATE_CHUNK_BYTES + 7 });
  assert.deepEqual(calls.map(call => call.path).filter(path => path !== '/api/update/preflight'), [
    '/api/update/begin', '/api/update/chunk', '/api/update/status', '/api/update/chunk', '/api/update/status',
    '/api/update/chunk', '/api/update/chunk',
  ]);
  assert.deepEqual(waits, [400, 1200]);
});

test('a chunk whose reply was lost is not sent twice', async () => {
  const statusAfter = Object.assign(({ received }) => ({ ok: true, phase: 'receiving', receivedBytes: received }), { landsBeforeDrop: true });
  const { card, calls } = flakyChunkCard({ failures: 1, statusAfter });
  const updater = createCardFirmwareUpdater({
    authority: card, release: release(), physicalConfirmation: 'owner-confirmation',
    storage: { getItem: () => null, setItem: () => {} }, sleep: async () => {},
  });
  await updater.preflight();
  await updater.begin();
  await updater.send();
  const chunks = calls.filter(call => call.path === '/api/update/chunk').map(call => call.init.body.offset);
  assert.deepEqual(chunks, [0, FIRMWARE_UPDATE_CHUNK_BYTES]);
});

test('a card that abandoned the transfer ends the update with the connection error', async () => {
  const statusAfter = () => ({ ok: true, phase: 'failed', receivedBytes: 0, lastError: 'aborted update request' });
  const { card } = flakyChunkCard({ failures: 1, statusAfter });
  let saved;
  const storage = { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
  const updater = createCardFirmwareUpdater({
    authority: card, release: release(), physicalConfirmation: 'owner-confirmation', storage, sleep: async () => {},
  });
  await updater.preflight();
  await updater.begin();
  await assert.rejects(updater.send(), /lost the connection during the firmware transfer/i);
  assert.equal(readFirmwareUpdateSession({ storage }).transferFailure, 'connection-lost');
});

test('chunk retries stop inside the card lease', async () => {
  let clock = 0;
  const statusAfter = ({ received }) => ({ ok: true, phase: 'receiving', receivedBytes: received });
  const { card, calls } = flakyChunkCard({ failures: 10, statusAfter });
  const updater = createCardFirmwareUpdater({
    authority: card, release: release(), physicalConfirmation: 'owner-confirmation',
    storage: { getItem: () => null, setItem: () => {} },
    now: () => clock, sleep: async ms => { clock += ms; },
  });
  await updater.preflight();
  await updater.begin();
  await assert.rejects(updater.send(), /lost the connection/i);
  assert.equal(calls.filter(call => call.path === '/api/update/chunk').length, 4, 'one send and three resends');
  assert.ok(clock <= 10_000);
});
