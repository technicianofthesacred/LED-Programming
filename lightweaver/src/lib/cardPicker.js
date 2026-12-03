import {
  DEFAULT_CARD_HOST, isLocalCardHost, normalizeCardHost, readStoredCardHost, readStoredCardHostHistory,
} from './cardConnection.js';
import {
  cardIdentityForgotAfter, normalizeCardIdentity, persistCardIdentity, readPersistedCardIdentity,
} from './cardIdentity.js';
import {
  detachCardBridgeForPicker, getCardBridgeState, openCardBridge, verifyCardBridgeIdentity,
} from './cardBridge.js';
import { getSharedCardLink, writeBridgeWasActive } from './cardLink.js';
import { readCardCommissioning } from './cardCommissioningFlow.js';
import { readCardWriteOwner } from './cardWriteLease.js';
import { hasStudioHardwareOperation } from './studioHardwareOperation.js';
import { resolveCardProject } from './cardProjectResolver.js';
import { supportsExactCardWrites } from './cardExactWrites.js';
import { classifyCardReadiness } from './cardReadiness.js';
import { activateCardTransport, probeCardTransport, revokeActiveCardTransportAuthority } from './cardTransport.js';
import { listProjectLibraryRecords } from './projectStorage.js';
import { getActiveUsbInspection } from './usbInspection.js';
import { cardNameFromStatus } from './cardNameRules.js';
import { pickCardName } from './cardDisplayName.js';

const HARDWARE_ID = /^lw-[a-f\d]{12}$/;
const STATION_IP = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const CARD_PREFIX = 'lw_card_picker_card_v1:';
const LABEL_PREFIX = 'lw_card_picker_label_v1:';
const SWEEP_CONCURRENCY = 16;
const SWEEP_TIMEOUT_MS = 900;

function browserStorage() {
  try { return globalThis.window?.localStorage; }
  catch { return null; }
}

function cleanText(value, length) {
  return typeof value === 'string' ? value.trim().slice(0, length) : '';
}

/**
 * The name shown for a picker card: its own name, else this browser's label,
 * else the account's name (account rows arrive as labels), else the project's.
 */
export function pickerCardName(card) {
  return pickCardName({
    cardName: card?.cardName,
    label: card?.label,
    fallback: card?.name || 'Lightweaver',
  });
}

export function normalizePickerAddress(value) {
  const text = cleanText(value, 253);
  const address = text.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (!address || !/^[\w.:-]+$/.test(address)) return '';
  try {
    const url = new URL(`http://${normalizeCardHost(address)}`);
    if (!isLocalCardHost(url.host) || ['localhost', '192.168.4.1'].includes(url.hostname)
      || url.hostname.startsWith('127.')) return '';
    return url.host;
  } catch { return ''; }
}

function stationAddress(value) {
  const host = normalizePickerAddress(value);
  return STATION_IP.test(host) ? host : '';
}

function pickerRecord(record, label = '') {
  return {
    id: record.id,
    label,
    // The card's own name, only ever set from a card that advertises it. The
    // project's name is `name` below, never this.
    cardName: cleanText(record.cardName, 32),
    name: cleanText(record.name, 128),
    host: normalizePickerAddress(record.host),
    hostname: normalizePickerAddress(record.hostname),
    address: stationAddress(record.address),
    projectId: cleanText(record.projectId, 128),
    projectRevision: Number.isSafeInteger(record.projectRevision) ? record.projectRevision : null,
    projectFingerprint: cleanText(record.projectFingerprint, 64),
    projectTitle: cleanText(record.projectTitle, 128),
    noProject: record.noProject === true,
    incompatible: record.incompatible === true,
    exactWrites: record.exactWrites === true,
    lastSeenAt: cleanText(record.lastSeenAt, 64),
  };
}

function storedRecord(storage, id) {
  try {
    const value = JSON.parse(storage?.getItem(CARD_PREFIX + id) || 'null');
    return value?.id === id ? value : null;
  } catch { return null; }
}

export function readCardPickerRecords() {
  const storage = browserStorage();
  const remembered = readPersistedCardIdentity({ storage });
  const ids = new Set();
  if (HARDWARE_ID.test(remembered?.id || '')) ids.add(remembered.id);
  try {
    for (let index = 0; index < storage?.length; index += 1) {
      const key = storage.key(index) || '';
      if (key.startsWith(CARD_PREFIX) && HARDWARE_ID.test(key.slice(CARD_PREFIX.length))) {
        ids.add(key.slice(CARD_PREFIX.length));
      }
    }
  } catch { /* The current pairing can still be shown if enumeration fails. */ }

  return Array.from(ids).flatMap(id => {
    const record = storedRecord(storage, id) || (remembered?.id === id ? remembered : null);
    if (!record) return [];
    let label = '';
    try { label = cleanText(storage?.getItem(LABEL_PREFIX + id), 80); }
    catch { /* Keep the firmware name when browser storage is unavailable. */ }
    return [pickerRecord(record, label)];
  });
}

export function rememberPickerCard(record) {
  if (!HARDWARE_ID.test(record?.id || '')) return false;
  const storage = browserStorage();
  if (!storage) return false;
  try {
    // Label and observations use different keys so a late discovery in
    // another tab can't restore a label that an operator has just changed.
    storage.setItem(CARD_PREFIX + record.id, JSON.stringify(pickerRecord(record)));
    return true;
  } catch { return false; }
}

export function readPickerLabel(id) {
  if (!HARDWARE_ID.test(id || '')) return '';
  try { return cleanText(browserStorage()?.getItem(LABEL_PREFIX + id), 80); }
  catch { return ''; }
}

// `allowUnrecorded` is for a card this browser has not seen yet, such as one the
// account remembers, so its name can be set before the first connection.
export function renamePickerCard(id, label, { allowUnrecorded = false } = {}) {
  if (!HARDWARE_ID.test(id || '')) return false;
  const storage = browserStorage();
  if (!storage) return false;
  if (!allowUnrecorded && !storedRecord(storage, id) && readPersistedCardIdentity({ storage })?.id !== id) return false;
  try {
    storage.setItem(LABEL_PREFIX + id, cleanText(label, 80));
    return true;
  } catch { return false; }
}

// Forgets what this browser remembers about a card. The paired card is still
// listed from its pairing until another card is chosen.
export function forgetPickerCard(id) {
  if (!HARDWARE_ID.test(id || '')) return false;
  const storage = browserStorage();
  if (!storage) return false;
  try {
    storage.removeItem(CARD_PREFIX + id);
    storage.removeItem(LABEL_PREFIX + id);
    return true;
  } catch { return false; }
}

// The account's cards as picker records. They are known by name and address
// only: this browser has not verified them, and selecting one still runs the
// picker's fresh card and boot check.
export function accountPickerRecords(rows = []) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    if (!HARDWARE_ID.test(row?.cardId || '')) return [];
    return [{
      ...pickerRecord({
        id: row.cardId,
        hostname: row.hostname,
        address: row.address,
        projectId: row.projectId,
        projectTitle: row.projectTitle,
        lastSeenAt: row.lastSeenAt,
      }, cleanText(row.name, 80)),
      fromAccount: true,
    }];
  });
}

// Account cards join the browser's own list. A card both know keeps this
// browser's record and only borrows what it lacks.
export function mergeAccountCards(records = [], rows = []) {
  const known = new Map(records.map(card => [card.id, card]));
  const merged = [...records];
  for (const account of accountPickerRecords(rows)) {
    const local = known.get(account.id);
    if (!local) {
      merged.push(account);
      continue;
    }
    const index = merged.indexOf(local);
    merged[index] = {
      ...local,
      label: local.label || account.label,
      hostname: local.hostname || account.hostname,
      address: local.address || account.address,
      projectTitle: local.projectTitle || (local.noProject ? '' : account.projectTitle),
    };
  }
  return merged;
}

// A name set on the account fills in only where this browser has none.
export function syncAccountLabels(rows = []) {
  for (const account of accountPickerRecords(rows)) {
    if (account.label && !readPickerLabel(account.id)) renamePickerCard(account.id, account.label, { allowUnrecorded: true });
  }
}

async function probePickerCard(host, { expectedCardId = '', fetchImpl, signal, timeoutMs } = {}) {
  return probeCardTransport({
    host,
    expectedCardId,
    signal,
    timeoutMs,
    // Discovery examines only the address the operator or verified card
    // supplied, even if another local service responds with a redirect.
    fetchImpl: (url, init) => fetchImpl(url, { ...init, redirect: 'error' }),
  });
}

function recordFromProbe(probe, browserProjects) {
  const status = probe.readiness;
  const id = status?.cardId;
  if (status?.app !== 'Lightweaver' || !HARDWARE_ID.test(id || '')) return null;

  const identity = normalizeCardIdentity(status, probe.host);
  const noProject = classifyCardReadiness(status).blank === true;
  const project = noProject || status.provisionalSetup ? null : resolveCardProject({
    evidence: status, browserProjects,
  });
  return pickerRecord({
    id,
    cardName: cardNameFromStatus(status),
    name: identity.name,
    host: probe.host,
    hostname: identity.hostname,
    // Store the queried IP only. A different IP mentioned in a response
    // needs its own verification and never becomes this card's route here.
    address: stationAddress(probe.host),
    noProject,
    projectId: noProject || status.provisionalSetup ? '' : identity.projectId,
    projectRevision: noProject || status.provisionalSetup ? null : identity.projectRevision,
    projectFingerprint: noProject || status.provisionalSetup ? '' : identity.projectFingerprint,
    projectTitle: project?.status === 'match' ? project.project?.name : '',
    incompatible: !probe.connected,
    exactWrites: probe.connected && supportsExactCardWrites(status),
    lastSeenAt: new Date().toISOString(),
  });
}

function mergePickerObservation(previous, current) {
  if (!previous) return current;
  return {
    ...(previous.address && !current.address ? previous : current),
    hostname: current.hostname || previous.hostname,
  };
}

function privateSubnet(value) {
  const address = stationAddress(value);
  if (!address) return '';
  const [first, second] = address.split('.').map(Number);
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) {
    return address.slice(0, address.lastIndexOf('.'));
  }
  return '';
}

async function localNetworkAccessGranted() {
  try {
    const permission = await globalThis.navigator?.permissions?.query({ name: 'local-network' });
    return permission?.state === 'granted';
  } catch { return false; }
}

// This list probes only for display. It never calls the transport activation,
// pairing, or bridge APIs, even when exactly one fresh device responds.
export async function searchPickerCards({
  hosts = [],
  signal,
  onCard = () => {},
  sweep = false,
  accountCards = [],
  fetchImpl = globalThis.fetch,
} = {}) {
  const canContinue = () => !signal?.aborted && !getActiveUsbInspection();
  if (!canContinue()) return { cards: [], unavailable: true };

  const records = readCardPickerRecords();
  const paired = readPersistedCardIdentity();
  const browserProjects = listProjectLibraryRecords();
  const accountRecords = accountPickerRecords(accountCards);
  // The account's addresses go first: a new computer has nothing else to try.
  const known = [
    ...accountRecords.flatMap(card => [card.address, card.hostname]),
    paired?.address,
    paired?.hostname,
    ...records.flatMap(card => [card.address, card.hostname, card.host]),
    readStoredCardHost(),
    ...readStoredCardHostHistory(),
    DEFAULT_CARD_HOST,
  ];
  const candidates = new Set((hosts.length && !sweep ? hosts : [...hosts, ...known]).map(normalizePickerAddress).filter(Boolean));
  const found = new Map();
  const stationHints = new Map();
  const check = async (host, timeoutMs, expectedCardId = '') => {
    if (!canContinue()) return;
    const probe = await probePickerCard(host, { fetchImpl, signal, timeoutMs, expectedCardId });
    if (!canContinue()) return;
    const card = recordFromProbe(probe, browserProjects);
    if (!card || (expectedCardId && card.id !== expectedCardId)) return;
    const wifi = probe.readiness.wifi;
    if (sweep && !card.address && wifi?.transport === 'station'
      && wifi.transition === 'station' && wifi.transitionPending === false) {
      const hint = stationAddress(wifi.stationIp || wifi.ip);
      if (hint && !candidates.has(hint)) stationHints.set(hint, card.id);
    }
    const previous = found.get(card.id);
    const merged = mergePickerObservation(previous, card);
    found.set(card.id, merged);
    // A hostname reply can arrive first. Provide a new observation if a
    // directly verified station IP becomes available later in the search.
    if (previous?.host !== merged.host) onCard(merged);
  };

  for (const batch of batches([...candidates], SWEEP_CONCURRENCY)) {
    await Promise.all(batch.map(host => check(host)));
  }
  if (sweep && canContinue() && (found.size || await localNetworkAccessGranted())) {
    for (const batch of batches([...stationHints], SWEEP_CONCURRENCY)) {
      await Promise.all(batch.map(([host, id]) => check(host, SWEEP_TIMEOUT_MS, id)));
    }
    const subnet = [...found.values(), ...records, ...accountRecords].map(card => privateSubnet(card.address)).find(Boolean);
    if (subnet) {
      const remaining = Array.from({ length: 254 }, (_, index) => `${subnet}.${index + 1}`)
        .filter(host => !candidates.has(host));
      for (const batch of batches(remaining, SWEEP_CONCURRENCY)) {
        if (!canContinue()) break;
        await Promise.all(batch.map(host => check(host, SWEEP_TIMEOUT_MS)));
      }
    }
  }
  return { cards: [...found.values()], unavailable: found.size === 0 };
}

// Safari, and every browser on an iPhone or iPad, will not let an https page
// fetch http://192.168.x.x, so direct probing cannot work there at all.
export function directProbingBlocked({ userAgent, protocol, maxTouchPoints } = {}) {
  const nav = globalThis.navigator;
  const ua = String(userAgent ?? nav?.userAgent ?? '');
  const proto = String(protocol ?? globalThis.location?.protocol ?? '');
  const touch = Number(maxTouchPoints ?? nav?.maxTouchPoints ?? 0);
  if (proto !== 'https:') return false;
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1)) return true;
  return /Safari\//.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg|OPR|Android/.test(ua);
}

/** Where to open a remembered card's own page: its address, else its hostname. */
export function pickerCardOpenAddress(card) {
  const address = stationAddress(card?.address);
  if (address) return address;
  const name = normalizePickerAddress(card?.hostname);
  if (!name) return '';
  return name.includes('.') ? name : `${name}.local`;
}

/**
 * Whether "Open this card" is offered: an account card with somewhere to go,
 * when this browser cannot probe directly or the search found nothing.
 */
export function canOpenPickerCard(card, { blocked = false, searchFailed = false } = {}) {
  return card?.fromAccount === true && HARDWARE_ID.test(card?.id || '')
    && (blocked || searchFailed) && Boolean(pickerCardOpenAddress(card));
}

/**
 * Open the card's own page as the bridge, then check which card answered.
 * Call it inside the click handler: the popup opens synchronously, before any
 * await, so the browser counts it as the owner's gesture. Returns at once with
 * `{ ok: false, reason }` when nothing opened, else `{ ok: true, verified }`
 * where `verified` settles to `{ ok: true, card }` or `{ ok: false, reason }`.
 */
export function openPickerCard(card, {
  openBridge = openCardBridge,
  verifyIdentity = verifyCardBridgeIdentity,
  bridgeState = getCardBridgeState,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  timeoutMs = 20000,
  pollMs = 250,
} = {}) {
  const host = pickerCardOpenAddress(card);
  if (!HARDWARE_ID.test(card?.id || '') || !host) return { ok: false, reason: 'invalid-card' };
  if (!openBridge(host)) return { ok: false, reason: 'popup-blocked' };
  const verified = (async () => {
    const started = Date.now();
    for (;;) {
      const state = bridgeState();
      if (state.connected && state.verified) break;
      if (Date.now() - started >= timeoutMs) return { ok: false, reason: 'bridge-timeout' };
      await sleep(pollMs);
    }
    const identity = await verifyIdentity(host);
    if (identity?.id !== card.id) return { ok: false, reason: 'wrong-card' };
    return { ok: true, card: identity };
  })().catch(error => ({ ok: false, reason: error?.reason || 'identity-missing' }));
  return { ok: true, verified };
}

function* batches(hosts, size) {
  for (let index = 0; index < hosts.length; index += size) yield hosts.slice(index, index + size);
}

function pickerSwitchBusy(link, currentId, targetId) {
  const state = link.getState();
  return Boolean(getActiveUsbInspection() || state.handoffCorrelation || getCardBridgeState().handoffCorrelation
    || ['pending', 'recovering'].includes(state.activity) || hasStudioHardwareOperation()
    || readCardCommissioning() || (currentId && readCardWriteOwner(currentId))
    || readCardWriteOwner(targetId));
}

function selectionId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
}

export async function selectPickerCard(record, { connect = false, signal, fetchImpl = globalThis.fetch } = {}) {
  if (signal?.aborted) return { ok: false, reason: 'cancelled' };
  if (getActiveUsbInspection()) return { ok: false, reason: 'usb-inspection' };
  const id = record?.id;
  const host = normalizePickerAddress(record?.host || record?.address || record?.hostname);
  if (!HARDWARE_ID.test(id || '') || !host) return { ok: false, reason: 'invalid-card' };
  const link = connect ? getSharedCardLink() : null;
  const previousPairing = connect ? readPersistedCardIdentity() : null;
  const previousGeneration = link?.getState().operationGeneration;
  const startedAt = Date.now();
  if (connect && pickerSwitchBusy(link, previousPairing?.id, id)) return { ok: false, reason: 'card-busy' };

  const probe = await probePickerCard(host, { expectedCardId: id, fetchImpl, signal });
  if (signal?.aborted) return { ok: false, reason: 'cancelled' };
  if (getActiveUsbInspection()) return { ok: false, reason: 'usb-inspection' };
  if (!probe.connected) return { ok: false, reason: probe.reason };
  const card = recordFromProbe(probe, listProjectLibraryRecords());
  if (card?.id !== id) return { ok: false, reason: 'identity-missing' };
  if (!connect) return { ok: true, card };
  if (!card.exactWrites) return { ok: false, reason: 'exact-writes-unavailable', card };

  const currentPairing = readPersistedCardIdentity();
  if (currentPairing?.id !== previousPairing?.id
    || currentPairing?.pickerSelectionId !== previousPairing?.pickerSelectionId
    || link.getState().operationGeneration !== previousGeneration
    || cardIdentityForgotAfter(startedAt)) return { ok: false, reason: 'connection-superseded' };
  if (pickerSwitchBusy(link, currentPairing?.id, id)) return { ok: false, reason: 'card-busy' };

  const expectedCard = {
    ...probe.card,
    address: card.address,
    exactWritesRequired: true,
    pickerSelectionId: selectionId(),
  };
  if (!persistCardIdentity(expectedCard)) return { ok: false, reason: 'storage-unavailable' };

  revokeActiveCardTransportAuthority();
  detachCardBridgeForPicker();
  writeBridgeWasActive(false);
  link.dispatch({ type: 'picker-identity-selected', host, expectedCard });
  const authority = activateCardTransport(probe, {
    expectedCardId: id,
    expectedPersistedCardId: id,
    expectedPickerSelectionId: expectedCard.pickerSelectionId,
    link,
    signal,
    fetchImpl,
  });
  return authority.connected
    ? { ok: true, card, connected: true, authority }
    : { ok: false, card, reason: authority.reason };
}
