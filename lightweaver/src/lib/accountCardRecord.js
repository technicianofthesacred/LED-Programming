import { isLocalCardHost } from './cardConnection.js';
import { usableCardStationIp } from './cardPostFlashNetwork.js';
import { normalizeCardReadiness } from './cardReadiness.js';
import { pickCardName } from './cardDisplayName.js';

// What the signed-in account remembers about a card, and when to tell it.
// Pure: nothing here touches the network, storage or the card.

const HARDWARE_ID = /^lw-[a-f\d]{12}$/;
const DNS_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/;
const FIRMWARE_VERSION = /^[A-Za-z\d][A-Za-z\d._+-]{0,31}$/;
const PROJECT_ID = /^[A-Za-z\d][A-Za-z\d._:-]{0,63}$/;
const DEFAULT_NAME = 'Lightweaver';

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function stationIpOf(value) {
  const bare = text(value, 253).replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  const ip = usableCardStationIp(bare);
  return ip && isLocalCardHost(ip) ? ip : '';
}

// The card's final home-network address, never the setup network's. The card's
// own report of a settled station join is stronger than the host we reached it by.
export function accountCardAddress(link) {
  const wifi = link?.readiness?.wifi;
  const settled = wifi?.transport === 'station' && wifi?.transition === 'station'
    && wifi?.transitionPending === false;
  return (settled && (stationIpOf(wifi.ip) || stationIpOf(wifi.stationIp)))
    || stationIpOf(link?.host)
    || '';
}

function accountHostname(value) {
  const host = text(value, 80).toLowerCase();
  const label = host.endsWith('.local') ? host.slice(0, -'.local'.length) : host;
  return DNS_LABEL.test(label) ? host : '';
}

// A normalized record with every field either valid for the server or null.
export function accountCardFields(input = {}) {
  const buildNumber = Number.isSafeInteger(input.buildNumber) && input.buildNumber > 0 ? input.buildNumber : null;
  const firmwareVersion = text(input.firmwareVersion, 32);
  const projectId = text(input.projectId, 64);
  return {
    name: text(input.name, 80) || null,
    hostname: accountHostname(input.hostname) || null,
    address: stationIpOf(input.address) || null,
    firmwareVersion: FIRMWARE_VERSION.test(firmwareVersion) ? firmwareVersion : null,
    buildNumber,
    projectId: PROJECT_ID.test(projectId) ? projectId : null,
    projectTitle: text(input.projectTitle, 160) || null,
  };
}

const COMPARED = ['name', 'hostname', 'address', 'firmwareVersion', 'buildNumber', 'projectId', 'projectTitle'];

function sameFields(a, b) {
  return COMPARED.every(key => (a?.[key] ?? null) === (b?.[key] ?? null));
}

/**
 * The row to save for a connected card, or null when nothing needs saving.
 *
 * - `previous`: what this page last sent for this card, `{ cardId, bootId, fields }`, or null.
 * - `link`: the shared card link state.
 * - `session`: the cloud session; only a signed-in account records cards.
 * - `label`: this browser's own name for the card, or ''. The firmware name is
 *   the project's name, so it is never stored as the card's name.
 * - `accountName`: the name the account already holds for this card, kept when
 *   this browser has no label of its own. A name the card reports for itself
 *   (readiness.cardName) wins over both.
 *
 * Saves once per card boot, then again only when a recorded field changes.
 */
export function accountCardToSave({ previous = null, link, session, label = '', accountName = '' } = {}) {
  if (session?.status !== 'authenticated') return null;
  if (!link || link.handoffCorrelation) return null;
  if (link.state !== 'connected-direct' && link.state !== 'connected-bridge') return null;
  const card = link.card;
  const cardId = card?.id;
  // The card must have answered with its own exact identity, and it must be
  // the card this link was set up for. A blank card still counts as known.
  const identity = normalizeCardReadiness(link.readiness);
  if (!identity.identityValid || !HARDWARE_ID.test(cardId || '') || identity.cardId !== cardId) return null;
  if (link.expectedCard?.id && link.expectedCard.id !== cardId) return null;
  const readiness = link.readiness;
  const bootId = identity.bootId;
  if (!bootId) return null;
  const address = accountCardAddress(link);
  if (!address) return null;

  const reportedName = text(card.name, 160);
  const hasProject = Boolean(text(readiness.projectId, 64)) && readiness.provisionalSetup !== true
    && link.cardBlank !== true;
  const fields = accountCardFields({
    // One rule (see cardDisplayName.js): the card's own name, else this browser's
    // label, else the account's.
    name: pickCardName({ cardName: readiness.cardName, label, accountName }),
    hostname: card.hostname,
    address,
    firmwareVersion: readiness.firmwareVersion || card.firmwareVersion,
    buildNumber: readiness.buildNumber || card.buildNumber,
    projectId: hasProject ? readiness.projectId : '',
    projectTitle: hasProject && reportedName && reportedName !== DEFAULT_NAME ? reportedName : '',
  });
  if (previous?.cardId === cardId && previous.bootId === bootId && sameFields(previous.fields, fields)) return null;
  return { cardId, bootId, fields };
}

/** The body for renaming a card on the account, keeping everything else it holds. */
export function renamedAccountCard(existing, record, label) {
  return accountCardFields({
    address: existing?.address || record?.address,
    hostname: existing?.hostname || record?.hostname,
    firmwareVersion: existing?.firmwareVersion,
    buildNumber: existing?.buildNumber,
    projectId: existing?.projectId || record?.projectId,
    projectTitle: existing?.projectTitle || record?.projectTitle,
    name: label,
  });
}
