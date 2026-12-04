import { cardReportsNoTouch } from './cardNeedsTouch.js';
import { readPersistedCardIdentity } from './cardIdentity.js';
export const FIRMWARE_UPDATE_CHUNK_BYTES = 32 * 1024;
export const FIRMWARE_UPDATE_SESSION_KEY = 'lw_firmware_update_session_v1';
export const USB_FIRMWARE_RECOVERY_PREFIX = 'lw_usb_firmware_recovery_v1:';
// Leave time for the longest observed card reply gaps (12.8 s) while
// detecting a dead transfer before the card's 15 s idle lease expires.
const UPDATE_REQUEST_TIMEOUT_MS = 13_000;
// Commit verifies the full image and reads the OTA partition back before reboot.
const UPDATE_COMMIT_TIMEOUT_MS = 30_000;
// A chunk whose connection dropped (Chrome pausing local network access, a
// Wi-Fi blip) is sent again after the card says where the transfer stands.
// The waits stay well inside the card's 15 s lease, which only an accepted
// chunk renews.
const CHUNK_RETRY_DELAYS_MS = Object.freeze([400, 1200, 2500]);
const CHUNK_RETRY_BUDGET_MS = 10_000;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const CARD_ID = /^lw-[A-Za-z0-9][A-Za-z0-9._:-]{0,60}$/;
const BUILD_ID = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FIRMWARE_VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/;
const usbRecoveryLocks = new WeakMap();

function text(value, max = 128) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function exactProjectHead(value) {
  if (value === '') return '';
  if (typeof value !== 'string') return null;
  const normalized = value.toLowerCase();
  return SHA256.test(normalized) ? normalized : null;
}

function browserSessionStorage() {
  try { return globalThis.window?.sessionStorage || null; }
  catch { return null; }
}

function browserRecoveryStorage() {
  try { return globalThis.window?.localStorage || null; }
  catch { return null; }
}

function validRelease(release) {
  const manifest = release?.manifest;
  const imageBytes = release?.imageBytes;
  const ticketBytes = release?.ticketBytes;
  const ticketSignature = release?.ticketSignature;
  const ticketSha256 = text(release?.ticketSha256, 64).toLowerCase();
  const imageSize = Number(release?.ticket?.image?.size ?? imageBytes?.byteLength);
  if (!manifest || !BUILD_ID.test(text(manifest.buildId, 40).toLowerCase())
    || !text(manifest.firmwareVersion, 48)
    || !Number.isSafeInteger(manifest.buildNumber) || manifest.buildNumber < 1
    || !SHA256.test(ticketSha256)
    || !(imageBytes instanceof Uint8Array) || imageBytes.byteLength < 1
    || !(ticketBytes instanceof Uint8Array) || ticketBytes.byteLength < 1
    || !(ticketSignature instanceof Uint8Array) || ticketSignature.byteLength !== 64
    || imageSize !== imageBytes.byteLength) {
    throw new Error('The verified firmware update release is incomplete.');
  }
  return { manifest, ticketSha256, imageBytes, ticketBytes, ticketSignature };
}

function binding(authority, release, physicalConfirmation, softwareGrant) {
  const noTouch = cardReportsNoTouch(authority?.readiness) || cardReportsNoTouch(authority);
  const grantPayload = typeof softwareGrant?.grantPayload === 'string' ? softwareGrant.grantPayload : '';
  const grantSignature = text(softwareGrant?.grantSignature, 128);
  const softwareAuthorized = Boolean(grantPayload && grantSignature);
  const result = {
    cardId: text(authority?.cardId, 64),
    bootId: text(authority?.bootId, 96),
    ownerSessionId: text(authority?.ownerSessionId, 128),
    operationGeneration: Number(authority?.operationGeneration),
    expectedProjectHead: exactProjectHead(authority?.projectHead),
    capability: text(authority?.ownerCapability, 512),
    physicalConfirmationNonce: text(physicalConfirmation, 160),
    grantPayload,
    grantSignature,
    releaseBuildId: text(release.manifest.buildId, 40).toLowerCase(),
    ticketSha256: release.ticketSha256,
  };
  if (!authority?.request || authority.revoked || !CARD_ID.test(result.cardId)
    || !result.bootId || !result.ownerSessionId
    || !Number.isSafeInteger(result.operationGeneration) || result.operationGeneration <= 0
    || result.expectedProjectHead === null
    // A card that reports ownerNoTouch needs the owner capability only: no confirmation nonce.
    || (!softwareAuthorized && (!result.capability || (!noTouch && !result.physicalConfirmationNonce)))) {
    throw new Error('A current exact-card update authorization is required.');
  }
  if (!softwareAuthorized
    && text(authority.ownerCapabilityExpectedHead, 64).toLowerCase() !== result.expectedProjectHead) {
    throw new Error('Owner authority is bound to a different project head.');
  }
  return Object.freeze({ ...result, authorization: softwareAuthorized ? 'software-grant' : noTouch ? 'owner' : 'physical-owner' });
}

function mutationHeaders(value, additions = {}) {
  return {
    'X-Lightweaver-Card-Id': value.cardId,
    'X-Lightweaver-Boot-Id': value.bootId,
    'X-Lightweaver-Owner-Session': value.ownerSessionId,
    'X-Lightweaver-Operation-Generation': String(value.operationGeneration),
    'X-Lightweaver-Expected-Head': value.expectedProjectHead,
    'X-Lightweaver-Capability': value.capability,
    'X-Lightweaver-Release-Build': value.releaseBuildId,
    'X-Lightweaver-Ticket-Sha256': value.ticketSha256,
    ...additions,
  };
}

function base64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64url(bytes) {
  return base64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function safeUsbWifiAttempt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !UUID.test(value.id || '')
    || typeof value.bootId !== 'string' || !value.bootId.trim()
    || value.bootId !== value.bootId.trim() || value.bootId.length > 96
    || (value.generation !== null
      && (!Number.isSafeInteger(value.generation) || value.generation < 1))) return null;
  return Object.freeze({ id: value.id, bootId: value.bootId, generation: value.generation });
}

function safeSession(value) {
  const usb = value?.mode === 'usb';
  const usbRecoveryId = usb ? value?.usbRecoveryId : undefined;
  const expectedProjectHead = exactProjectHead(value?.expectedProjectHead);
  const session = {
    version: 1,
    cardId: text(value?.cardId, 64),
    previousBootId: text(value?.previousBootId, 96),
    expectedProjectHead,
    expectedProjectFingerprint: text(value?.expectedProjectFingerprint, 64).toLowerCase(),
    targetFirmwareVersion: text(value?.targetFirmwareVersion, 48),
    targetBuildId: text(value?.targetBuildId, 40).toLowerCase(),
    targetBuildNumber: Number(value?.targetBuildNumber),
    ticketSha256: text(value?.ticketSha256, 64).toLowerCase(),
    phase: text(value?.phase, 32),
    acknowledgedBytes: Number(value?.acknowledgedBytes || 0),
  };
  if (session.version !== 1 || !CARD_ID.test(session.cardId)
    || (usbRecoveryId !== undefined && (typeof usbRecoveryId !== 'string' || !UUID.test(usbRecoveryId)
      || !FIRMWARE_VERSION.test(session.targetFirmwareVersion)
      || !/^[A-Za-z0-9._:-]*$/.test(session.previousBootId)
      || (session.expectedProjectFingerprint && !/^[a-f0-9]{16,64}$/.test(session.expectedProjectFingerprint))))
    || (!usb && !session.previousBootId)
    || session.expectedProjectHead === null || !BUILD_ID.test(session.targetBuildId)
    || !Number.isSafeInteger(session.targetBuildNumber) || session.targetBuildNumber < 1
    || !SHA256.test(session.ticketSha256)
    || !Number.isSafeInteger(session.acknowledgedBytes) || session.acknowledgedBytes < 0) return null;
  const usbWifiAttempt = usb ? safeUsbWifiAttempt(value?.usbWifiAttempt) : null;
  const transferFailure = session.phase === 'transfer-interrupted'
    && ['timeout', 'connection-lost'].includes(value?.transferFailure) ? value.transferFailure : '';
  return Object.freeze({ ...(usb ? { mode: 'usb' } : {}), ...session,
    ...(usbRecoveryId ? { usbRecoveryId } : {}),
    ...(transferFailure ? { transferFailure } : {}),
    ...(usbWifiAttempt ? { usbWifiAttempt } : {}) });
}

function readStoredSession(storage, key = FIRMWARE_UPDATE_SESSION_KEY) {
  try { return safeSession(JSON.parse(storage?.getItem?.(key) || 'null')); }
  catch { return null; }
}

function usbRecoveryCardPrefix(cardId = '') {
  return USB_FIRMWARE_RECOVERY_PREFIX + (cardId ? `${encodeURIComponent(cardId)}:` : '');
}

function usbRecoveryKey(session) {
  return usbRecoveryCardPrefix(session.cardId) + session.usbRecoveryId;
}

function usbRecoveryKeys(storage, cardId = '') {
  const prefix = usbRecoveryCardPrefix(cardId);
  const keys = [];
  for (let index = 0; index < (storage?.length || 0); index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

function readUsbRecovery(storage, key) {
  const saved = readStoredSession(storage, key);
  if (!saved?.usbRecoveryId || usbRecoveryKey(saved) !== key || saved.phase !== 'verification-unknown') return null;
  const { usbWifiAttempt: _discarded, ...marker } = saved;
  return Object.freeze(marker);
}

// This record is a warning and readback correlation only. A tab's richer USB
// or Wi-Fi session stays in session storage and cannot outlive its marker.
export function readFirmwareUpdateSession({
  storage = browserSessionStorage(),
  recoveryStorage = browserRecoveryStorage(),
  rememberedCardId = readPersistedCardIdentity()?.id || '',
} = {}) {
  const tab = readStoredSession(storage);
  if (tab && !tab.usbRecoveryId) return tab;
  if (tab?.usbRecoveryId && (!rememberedCardId || rememberedCardId === tab.cardId)
    && sameRecoveryIdentity(tab, readUsbRecovery(recoveryStorage, usbRecoveryKey(tab)))) return tab;
  try {
    const keys = usbRecoveryKeys(recoveryStorage, rememberedCardId);
    return keys.length === 1 ? readUsbRecovery(recoveryStorage, keys[0]) : null;
  } catch { return null; }
}

export function hasPendingUsbFirmwareRecovery(cardId, recoveryStorage = browserRecoveryStorage()) {
  if (!CARD_ID.test(cardId || '')) return false;
  try { return usbRecoveryKeys(recoveryStorage, cardId).length > 0; }
  catch { return true; }
}

export function subscribeToUsbFirmwareRecovery(listener) {
  const notify = event => {
    if (event.key === null || event.key?.startsWith(USB_FIRMWARE_RECOVERY_PREFIX)) listener();
  };
  globalThis.window?.addEventListener('storage', notify);
  return () => globalThis.window?.removeEventListener('storage', notify);
}

export async function withUsbFirmwareRecoveryLock(cardId, work, { locks = globalThis.navigator?.locks } = {}) {
  if (!CARD_ID.test(cardId || '') || typeof work !== 'function') throw new Error('An exact USB card is required.');
  if (typeof locks?.request !== 'function') {
    throw new Error('This browser cannot coordinate USB recovery across tabs. Use an up-to-date Chrome or Edge window in the same browser profile, then retry.');
  }
  return locks.request(`lightweaver-usb-firmware:${cardId}`, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Another Studio tab is working with this USB card. Wait for it to finish, then check the running firmware again.');
    usbRecoveryLocks.set(lock, cardId);
    try { return await work(lock); }
    finally { usbRecoveryLocks.delete(lock); }
  });
}

export function clearFirmwareUpdateSession({ storage = browserSessionStorage() } = {}) {
  try { storage?.removeItem?.(FIRMWARE_UPDATE_SESSION_KEY); return true; }
  catch { return false; }
}

const RECOVERY_IDENTITY_FIELDS = Object.freeze([
  'mode',
  'usbRecoveryId',
  'cardId',
  'previousBootId',
  'targetFirmwareVersion',
  'targetBuildId',
  'targetBuildNumber',
  'ticketSha256',
  'expectedProjectHead',
  'expectedProjectFingerprint',
]);

function sameRecoveryIdentity(left, right) {
  return Boolean(left && right) && RECOVERY_IDENTITY_FIELDS.every(field => left[field] === right[field]);
}

export function clearFirmwareUpdateSessionIfMatches(expected, {
  storage = browserSessionStorage(),
  recoveryStorage = browserRecoveryStorage(),
  lock,
} = {}) {
  const safeExpected = safeSession(expected);
  if (!safeExpected) return false;
  if (!safeExpected.usbRecoveryId) {
    return sameRecoveryIdentity(safeExpected, readStoredSession(storage)) && clearFirmwareUpdateSession({ storage });
  }
  if (usbRecoveryLocks.get(lock) !== safeExpected.cardId) return false;
  const key = usbRecoveryKey(safeExpected);
  if (!sameRecoveryIdentity(safeExpected, readUsbRecovery(recoveryStorage, key))) return false;
  try { recoveryStorage.removeItem(key); }
  catch { return false; }
  if (sameRecoveryIdentity(safeExpected, readStoredSession(storage))) clearFirmwareUpdateSession({ storage });
  return true;
}

function persistSession(session, storage) {
  const safe = safeSession(session);
  if (!safe) throw new Error('Firmware update recovery state is incomplete.');
  storage?.setItem?.(FIRMWARE_UPDATE_SESSION_KEY, JSON.stringify(safe));
  return safe;
}

export function beginUsbFirmwareUpdateSession(value, {
  storage = browserSessionStorage(),
  recoveryStorage = browserRecoveryStorage(),
  lock,
} = {}) {
  const usbRecoveryId = globalThis.crypto?.randomUUID?.();
  const pending = safeSession({
    ...value, mode: 'usb', phase: 'sending', acknowledgedBytes: 0,
    usbWifiAttempt: undefined, usbRecoveryId,
  });
  if (!usbRecoveryId || !pending || !storage || !recoveryStorage) {
    throw new Error('Studio could not save USB update recovery in this browser. No firmware was written.');
  }
  if (usbRecoveryLocks.get(lock) !== pending.cardId) throw new Error('Studio could not lock this exact USB card for the update.');
  if (hasPendingUsbFirmwareRecovery(pending.cardId, recoveryStorage)) {
    throw new Error('An earlier USB transfer for this card still needs verification. No firmware was written.');
  }
  const key = usbRecoveryKey(pending);
  try {
    // Keep the marker immutable. Only a new explicit start can create one, and
    // only exact terminal readback clears this unique key.
    recoveryStorage.setItem(key, JSON.stringify({ ...pending, phase: 'verification-unknown' }));
    return persistSession(pending, storage);
  } catch {
    try { recoveryStorage.removeItem(key); } catch { /* no firmware write has started */ }
    throw new Error('Studio could not save USB update recovery in this browser. No firmware was written.');
  }
}

export function saveFirmwareUpdateSession(value, {
  storage = browserSessionStorage(),
  recoveryStorage = browserRecoveryStorage(),
} = {}) {
  const next = safeSession(value);
  if (next?.usbRecoveryId && !sameRecoveryIdentity(next, readUsbRecovery(recoveryStorage, usbRecoveryKey(next)))) {
    throw new Error('The saved USB transfer was already resolved or changed. Recheck this card before continuing.');
  }
  if (value?.usbWifiAttempt != null) {
    const current = readFirmwareUpdateSession({ storage, recoveryStorage });
    if (!next?.usbWifiAttempt || !current || next.mode !== 'usb' || current.mode !== 'usb'
      || !sameRecoveryIdentity(current, next)) {
      throw new Error('USB Wi-Fi attempt must belong to the same firmware update session.');
    }
  }
  return persistSession({ version: 1, ...value }, storage);
}

export function correlateFirmwareUpdateReconnect(rawSession, status = {}) {
  const session = safeSession(rawSession);
  if (!session) return { ok: false, reason: 'session-invalid' };
  if (text(status.cardId ?? status.id, 64) !== session.cardId) return { ok: false, reason: 'wrong-card' };
  const bootId = text(status.bootId, 96);
  if (!bootId) return { ok: false, reason: 'boot-missing' };
  if (bootId === session.previousBootId) return { ok: false, reason: 'boot-unchanged' };
  if (text(status.firmwareVersion, 48) !== session.targetFirmwareVersion
    || text(status.buildId, 40).toLowerCase() !== session.targetBuildId) {
    return { ok: false, reason: 'target-mismatch' };
  }
  if (exactProjectHead(status.projectHead) !== session.expectedProjectHead
    || (session.expectedProjectFingerprint
      && text(status.projectFingerprint, 64).toLowerCase() !== session.expectedProjectFingerprint)) {
    return { ok: false, reason: 'project-changed' };
  }
  return { ok: true, reason: '', status };
}

export function correlateFirmwareUpdateRecovery(rawSession, updateStatus = {}, readiness = {}) {
  const session = safeSession(rawSession);
  if (!session) return { ok: false, terminal: false, phase: '', reason: 'session-invalid' };
  if (text(readiness.cardId ?? readiness.id, 64) !== session.cardId) {
    return { ok: false, terminal: false, phase: '', reason: 'wrong-card' };
  }
  const bootId = text(readiness.bootId, 96);
  if (!bootId) return { ok: false, terminal: false, phase: '', reason: 'boot-missing' };
  const projectHeadMustMatch = session.mode !== 'usb' || Boolean(session.expectedProjectHead);
  const projectMatches = (!projectHeadMustMatch || exactProjectHead(readiness.projectHead) === session.expectedProjectHead)
    && (!session.expectedProjectFingerprint
      || text(readiness.projectFingerprint, 64).toLowerCase() === session.expectedProjectFingerprint);
  if (session.previousBootId && bootId === session.previousBootId) {
    // A lost commit reply is safe to retry only when the same running card
    // confirms it abandoned this target and scheduled no reboot.
    const lastError = text(updateStatus.lastError, 200);
    if (session.mode !== 'usb' && session.phase === 'commit-pending' && projectMatches
      && updateStatus.phase === 'failed' && updateStatus.expectedBuildId === session.targetBuildId
      && lastError && updateStatus.receivedBytes === 0
      && updateStatus.pendingSlot === '' && updateStatus.rebootCorrelation === '') {
      return { ok: false, terminal: true, phase: 'commit-rejected', reason: lastError };
    }
    return { ok: false, terminal: false, phase: '', reason: 'boot-unchanged' };
  }
  if (!projectMatches) {
    return { ok: false, terminal: false, phase: '', reason: 'project-changed' };
  }
  const reportedPhase = text(updateStatus.phase, 32);
  const exactUsbBuildNumber = session.mode === 'usb' && (session.usbRecoveryId || ['sending', 'verification-unknown'].includes(session.phase));
  const runningTarget = text(readiness.firmwareVersion, 48) === session.targetFirmwareVersion
    && text(readiness.buildId, 40).toLowerCase() === session.targetBuildId;
  // The card keeps its rollback record in memory that survives every restart
  // and every USB flash, and repeats it on each status read until it loses
  // power. A rollback of THIS update leaves the card on the build it had
  // before, never on the target. So a card that is running the exact target
  // build and still says `rolled-back` is repeating an older update's record:
  // it says nothing about this one, and is read as the card saying nothing.
  // Without this a preserving USB update, which arms no handoff of its own and
  // so can never overwrite that record, is reported as failed after it worked.
  const phase = reportedPhase === 'rolled-back' && runningTarget ? 'idle' : reportedPhase;
  if (phase === 'rolled-back') {
    const reportedRestoredBuild = Number(updateStatus.restoredBuildNumber);
    return {
      ok: false, terminal: true, phase, reason: text(updateStatus.rollbackReason, 96) || 'health-check-failed',
      restoredBuildNumber: Number.isSafeInteger(reportedRestoredBuild) && reportedRestoredBuild > 0
        ? reportedRestoredBuild
        : Number.isSafeInteger(Number(readiness.buildNumber)) ? Number(readiness.buildNumber) : null,
    };
  }
  if (!runningTarget || (exactUsbBuildNumber && readiness.buildNumber !== session.targetBuildNumber)) {
    return { ok: false, terminal: false, phase, reason: 'target-mismatch' };
  }
  if (phase === 'probation') return { ok: false, terminal: false, phase, reason: '' };
  if (!phase || phase === 'idle') {
    const runtimeKnownGood = readiness.runtimePhase === 'ready'
      && readiness.knownGoodProject === true
      && readiness.commandReady === true
      && readiness.outputReady === true
      && readiness.playbackReady === true
      && readiness.provisionalSetup !== true;
    // The health proof answers one question: did the project this update promised
    // to PRESERVE survive the write? A session that recorded no project head made
    // no such promise — a blank card, or the USB bootstrap, which resets the chip
    // without arming an OTA handoff and so can only ever read back `idle`. Demanding
    // wiring-dependent evidence from a card that was never wired rejects a perfectly
    // good update forever, and `runtime-not-known-good` is non-terminal, so the
    // owner gets the 45-second retry cycle with no way out.
    if (session.expectedProjectHead && !runtimeKnownGood) {
      return { ok: false, terminal: false, phase, reason: 'runtime-not-known-good' };
    }
    return {
      ok: true,
      terminal: true,
      phase: 'valid',
      reason: '',
      evidence: runtimeKnownGood ? 'runtime-known-good' : 'exact-target-readback',
    };
  }
  if (phase !== 'valid') return { ok: false, terminal: false, phase, reason: 'update-not-valid' };
  const capability = readiness?.capabilities?.firmwareUpdate;
  if (capability?.version !== 1 || capability.network !== true) {
    return { ok: false, terminal: false, phase, reason: 'update-capability-missing' };
  }
  return { ok: true, terminal: true, phase, reason: '' };
}

// A failed transfer can leave a different build running. That build is never
// evidence of update success. It can only be acknowledged after an exact
// readback proves the same card and preserved project on a healthy boot.
export function correlateKeptUsbFirmware(rawSession, updateStatus = {}, readiness = {}) {
  const session = safeSession(rawSession);
  if (!session?.usbRecoveryId || !readiness) return null;
  const reportedUpdate = updateStatus || {};
  // This only identifies what is running now. The original transfer's
  // verdict still requires a different boot when its prior boot was known.
  const result = correlateFirmwareUpdateRecovery({ ...session, previousBootId: '' }, reportedUpdate, readiness);
  if (result.reason !== 'target-mismatch' && result.phase !== 'rolled-back') return null;
  const runningBuild = typeof readiness.buildId === 'string' ? readiness.buildId.toLowerCase() : '';
  const runningVersion = readiness.firmwareVersion;
  const runningNumber = readiness.buildNumber;
  const quiet = !reportedUpdate.phase || ['idle', 'valid', 'rolled-back'].includes(reportedUpdate.phase);
  const ready = readiness.runtimePhase === 'ready' && readiness.knownGoodProject === true
    && readiness.commandReady === true && readiness.outputReady === true && readiness.playbackReady === true
    && readiness.provisionalSetup !== true;
  const blank = readiness.runtimePhase === 'factory' && readiness.knownGoodProject === false
    && !readiness.projectId && !readiness.projectFingerprint && !session.expectedProjectHead && !session.expectedProjectFingerprint;
  if (!quiet || (!ready && !blank) || !BUILD_ID.test(runningBuild) || runningBuild === session.targetBuildId
    || typeof runningVersion !== 'string' || runningVersion.length > 48 || !FIRMWARE_VERSION.test(runningVersion)
    || !Number.isSafeInteger(runningNumber) || runningNumber < 1) return null;
  return {
    cardId: session.cardId, firmwareVersion: runningVersion, buildId: runningBuild,
    buildNumber: runningNumber, bootId: readiness.bootId,
    projectId: readiness.projectId || '', projectRevision: readiness.projectRevision ?? null,
    projectHead: readiness.projectHead || '', projectFingerprint: readiness.projectFingerprint || '',
  };
}

export async function readFirmwareUpdateStatus(authority, { signal } = {}) {
  if (typeof authority?.request !== 'function') throw new Error('The card update status route is unavailable.');
  const deadline = AbortSignal.timeout(UPDATE_REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  requestSignal.throwIfAborted();
  const result = await authority.request('/api/update/status', { method: 'GET', signal: requestSignal });
  requestSignal.throwIfAborted();
  if (!result || result.ok === false) throw new Error(result?.message || 'The card update status could not be read.');
  return result;
}

export function createCardFirmwareUpdater({
  authority,
  release: rawRelease,
  physicalConfirmation,
  softwareGrant,
  projectFingerprint = authority?.readiness?.projectFingerprint || '',
  storage = browserSessionStorage(),
  onProgress,
  sleep = defaultSleep,
  now = () => Date.now(),
} = {}) {
  const release = validRelease(rawRelease);
  const exactBinding = binding(authority, release, physicalConfirmation, softwareGrant);
  let phase = 'idle';
  let leaseId = '';
  let acknowledgedBytes = 0;
  let revoked = false;
  let updateCapability = '';
  const stopWatching = authority.watch?.(() => { revoked = true; }) || (() => {});
  const assertCurrent = () => {
    if (revoked || authority.revoked
      || text(authority.cardId, 64) !== exactBinding.cardId
      || text(authority.bootId, 96) !== exactBinding.bootId
      || Number(authority.operationGeneration) !== exactBinding.operationGeneration
      || text(authority.projectHead, 64).toLowerCase() !== exactBinding.expectedProjectHead) {
      throw new Error('Firmware update authority changed. Reconnect and confirm the exact card again.');
    }
  };
  const session = (nextPhase, transferFailure) => persistSession({
    cardId: exactBinding.cardId,
    previousBootId: exactBinding.bootId,
    expectedProjectHead: exactBinding.expectedProjectHead,
    expectedProjectFingerprint: text(projectFingerprint, 64).toLowerCase(),
    targetFirmwareVersion: release.manifest.firmwareVersion,
    targetBuildId: release.manifest.buildId,
    targetBuildNumber: release.manifest.buildNumber,
    ticketSha256: release.ticketSha256,
    phase: nextPhase,
    acknowledgedBytes,
    transferFailure,
  }, storage);
  const request = async (path, init = {}, timeoutMs = UPDATE_REQUEST_TIMEOUT_MS) => {
    assertCurrent();
    const signal = AbortSignal.timeout(timeoutMs);
    let result;
    try {
      result = await authority.request(path, { ...init, signal });
    } finally {
      // Some browsers report a generic fetch error after the timeout aborts.
      signal.throwIfAborted();
    }
    assertCurrent();
    if (result?.ok === false) {
      // The card never sends `message` — its refusal reason travels in the 409
      // `detail` field (LightweaverFirmwareUpdate.cpp `sendUpdateError`) or, for
      // the project-repository case, `projectRepositoryMessage` (the same
      // string firmware 1.1.36 also publishes on /api/status). Reading
      // `result.message` here always fell through to the generic fallback.
      const cardReason = text(result.detail, 200) || text(result.projectRepositoryMessage, 200);
      const error = new Error(cardReason || `Card refused firmware update at ${path}.`);
      error.reason = result.reason || result.error || 'update-refused';
      error.cardRefusal = true;
      throw error;
    }
    return result || {};
  };
  const body = additions => {
    const { authorization: _authorization, grantPayload: _grantPayload, grantSignature: _grantSignature, ...common } = exactBinding;
    return { ...common, ...additions };
  };

  // Sends one chunk. Only a dropped connection is retried: a card refusal or
  // a timeout (the lease is gone by then) ends the transfer as before. Before
  // each resend the card's own status says whether the chunk landed, so a
  // chunk is never written twice and a lost reply is not a failure. A card
  // that abandoned the transfer (older firmware cancels on a cut-off body)
  // answers with another phase, and the first error stands.
  const sendChunkWithRetry = async ({ sequence, offset, chunk, startedAt }) => {
    const post = () => request('/api/update/chunk', {
      method: 'POST',
      headers: mutationHeaders(exactBinding),
      body: body({ leaseId, sequence, offset, data: base64(chunk), updateCapability }),
    });
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await post();
      } catch (cause) {
        const dropped = cause instanceof TypeError && cause?.cardRefusal !== true;
        let resolved = null;
        for (let wait = attempt; dropped && !resolved && wait < CHUNK_RETRY_DELAYS_MS.length; wait += 1) {
          if (now() + CHUNK_RETRY_DELAYS_MS[wait] - startedAt > CHUNK_RETRY_BUDGET_MS) break;
          await sleep(CHUNK_RETRY_DELAYS_MS[wait]);
          attempt = wait;
          let status;
          try {
            status = await request('/api/update/status', { method: 'GET' });
          } catch {
            continue; // still unreachable: wait longer
          }
          const received = Number(status?.receivedBytes);
          if (status?.phase !== 'receiving' || !Number.isSafeInteger(received)) throw cause;
          if (received === offset + chunk.byteLength) resolved = { landed: true, receivedBytes: received };
          else if (received === offset) resolved = { landed: false };
          else throw cause;
        }
        if (!resolved) throw cause;
        if (resolved.landed) return { ok: true, receivedBytes: resolved.receivedBytes };
        onProgress?.({ phase: 'sending', acknowledgedBytes, totalBytes: release.imageBytes.byteLength, retrying: true });
      }
    }
  };

  return Object.freeze({
    get phase() { return phase; },
    get acknowledgedBytes() { return acknowledgedBytes; },
    async preflight() {
      const result = await request('/api/update/preflight', {
        method: 'POST', headers: mutationHeaders(exactBinding),
        body: body({
          imageSize: release.imageBytes.byteLength,
          targetFirmwareVersion: release.manifest.firmwareVersion,
          ticket: base64(release.ticketBytes),
          signature: base64url(release.ticketSignature),
          ...(exactBinding.authorization === 'software-grant' ? {
            grantPayload: exactBinding.grantPayload,
            grantSignature: exactBinding.grantSignature,
          } : {}),
        }),
      });
      if (exactBinding.authorization === 'software-grant') {
        updateCapability = text(result.updateCapability, 160);
        if (!updateCapability) throw new Error('The card did not issue an update-only capability.');
      }
      phase = 'preflight'; session(phase); return result;
    },
    async begin() {
      const result = await request('/api/update/begin', {
        method: 'POST', headers: mutationHeaders(exactBinding), body: body({ imageSize: release.imageBytes.byteLength, updateCapability }),
      });
      leaseId = text(result.leaseId, 128);
      acknowledgedBytes = Number(result.receivedBytes || 0);
      if (!leaseId || acknowledgedBytes !== 0) throw new Error('Card returned an invalid update lease.');
      phase = 'sending'; session(phase); return result;
    },
    async send() {
      if (!leaseId || phase !== 'sending') throw new Error('Firmware update has no active transfer.');
      try {
        for (let offset = acknowledgedBytes, sequence = Math.floor(offset / FIRMWARE_UPDATE_CHUNK_BYTES) + 1;
          offset < release.imageBytes.byteLength; sequence += 1) {
          const chunk = release.imageBytes.slice(offset, Math.min(offset + FIRMWARE_UPDATE_CHUNK_BYTES, release.imageBytes.byteLength));
          const result = await sendChunkWithRetry({ sequence, offset, chunk, startedAt: now() });
          const next = Number(result.receivedBytes);
          if (next !== offset + chunk.byteLength) throw new Error('Card update acknowledgement did not match the sent bytes.');
          acknowledgedBytes = next;
          offset = next;
          session('sending');
          onProgress?.({ phase: 'sending', acknowledgedBytes, totalBytes: release.imageBytes.byteLength });
        }
      } catch (cause) {
        phase = 'transfer-interrupted';
        stopWatching();
        const timedOut = cause?.name === 'TimeoutError';
        const connectionLost = cause instanceof TypeError;
        session(phase, timedOut ? 'timeout' : connectionLost ? 'connection-lost' : '');
        if (timedOut) {
          throw new Error('The card stopped responding during the firmware transfer.', { cause });
        }
        if (connectionLost) {
          throw new Error('Studio lost the connection during the firmware transfer. If Chrome asks to let this site reach devices on your local network, allow it, then try again. The card keeps running its current firmware.', { cause });
        }
        throw cause;
      }
      return { ok: true, receivedBytes: acknowledgedBytes };
    },
    async commit() {
      if (phase !== 'sending' || !leaseId || acknowledgedBytes !== release.imageBytes.byteLength) {
        throw new Error('Firmware update has no fully acknowledged transfer to commit.');
      }
      assertCurrent();
      // The card can finish verifying and reboot before Studio receives its reply.
      // Save the exact target first so a reload can verify it without sending again.
      const pending = session('commit-pending');
      phase = pending.phase;
      const finishCommit = nextPhase => {
        const current = readFirmwareUpdateSession({ storage });
        if (current?.phase === pending.phase
          && current.mode === pending.mode && current.ticketSha256 === pending.ticketSha256
          && current.acknowledgedBytes === pending.acknowledgedBytes
          && RECOVERY_IDENTITY_FIELDS.every(field => current[field] === pending[field])) {
          session(nextPhase);
        }
        phase = nextPhase;
      };
      try {
        const result = await request('/api/update/commit', {
          method: 'POST', headers: mutationHeaders(exactBinding), body: body({ leaseId, updateCapability }),
        }, UPDATE_COMMIT_TIMEOUT_MS);
        if (result.ok !== true) throw new Error('The card did not confirm the firmware commit.');
        finishCommit('restarting');
        return result;
      } catch (cause) {
        if (cause?.cardRefusal === true || (cause?.reason === 'http' && cause?.details?.ok === false)) {
          finishCommit('commit-rejected');
          throw cause;
        }
        const error = new Error('Studio could not confirm the firmware commit. Check the running firmware on this card before trying another update.', { cause });
        error.code = 'wifi-commit-verification-unknown';
        throw error;
      } finally {
        stopWatching();
      }
    },
    async readStatus() {
      // Only local operations can write the recovery record. A delayed status
      // read can arrive after recovery clears the record or after a new attempt.
      return readFirmwareUpdateStatus(authority);
    },
    async cancel() {
      try {
        const result = await request('/api/update/cancel', {
          method: 'POST', headers: mutationHeaders(exactBinding), body: body({ leaseId, updateCapability }),
        });
        phase = 'cancelled'; session(phase); return result;
      } finally { stopWatching(); }
    },
    reconnect(status) {
      const result = correlateFirmwareUpdateReconnect(readStoredSession(storage), status);
      if (result.ok) { phase = 'reconnected'; session(phase); stopWatching(); }
      return result;
    },
  });
}
