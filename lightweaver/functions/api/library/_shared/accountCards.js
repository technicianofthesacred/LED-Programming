import { LibraryValidationError } from './validation.js';

// The cards a signed-in account has used. A convenience register: nothing here
// authorizes a write to a card, and an account only ever reaches its own rows.

export const ACCOUNT_CARD_LIMIT = 64;

const CARD_ID = /^lw-[a-f\d]{12}$/;
const DNS_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/;
const FIRMWARE_VERSION = /^[A-Za-z\d][A-Za-z\d._+-]{0,31}$/;
const PROJECT_ID = /^[A-Za-z\d][A-Za-z\d._:-]{0,63}$/;
const FIELDS = ['name', 'hostname', 'address', 'firmwareVersion', 'buildNumber', 'projectId', 'projectTitle'];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function fail(message) {
  throw new LibraryValidationError('invalid_request', message);
}

export function validateAccountCardId(value) {
  if (typeof value !== 'string' || !CARD_ID.test(value)) fail('A valid card id is required.');
  return value;
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail(`The card ${label} must be text.`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max || CONTROL.test(text)) fail(`The card ${label} is not valid.`);
  return text;
}

function privateStationAddress(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('The card address must be text.');
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) fail('The card address must be a private IPv4 address.');
  const octets = match.slice(1).map(part => {
    if (part.length > 1 && part.startsWith('0')) fail('The card address must be a private IPv4 address.');
    return Number(part);
  });
  if (octets.some(octet => octet > 255)) fail('The card address must be a private IPv4 address.');
  const [a, b, , d] = octets;
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isPrivate || d === 0 || d === 255) fail('The card address must be a private IPv4 address.');
  if (value === '192.168.4.1') fail('The setup network address is not a card address.');
  return value;
}

function optionalHostname(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('The card hostname must be text.');
  const host = value.trim().toLowerCase();
  if (!host) return null;
  const label = host.endsWith('.local') ? host.slice(0, -'.local'.length) : host;
  if (!DNS_LABEL.test(label)) fail('The card hostname must be one name, optionally ending in .local.');
  return host;
}

function optionalBuildNumber(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) fail('The card build number must be a positive whole number.');
  return value;
}

// Strict: unknown fields are refused so a client cannot park arbitrary data here.
export function validateAccountCard(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('A card record is required.');
  for (const key of Object.keys(body)) {
    if (!FIELDS.includes(key)) fail('The card record has a field that is not supported.');
  }
  const firmwareVersion = optionalText(body.firmwareVersion, 'firmware version', 32);
  if (firmwareVersion && !FIRMWARE_VERSION.test(firmwareVersion)) fail('The card firmware version is not valid.');
  const projectId = optionalText(body.projectId, 'project id', 64);
  if (projectId && !PROJECT_ID.test(projectId)) fail('The card project id is not valid.');
  return {
    name: optionalText(body.name, 'name', 80),
    hostname: optionalHostname(body.hostname),
    address: privateStationAddress(body.address),
    firmwareVersion,
    buildNumber: optionalBuildNumber(body.buildNumber),
    projectId,
    projectTitle: optionalText(body.projectTitle, 'project title', 160),
  };
}

// One key per signed-in person: the native account id, or the Access subject.
export function accountKeyOf(identity) {
  if (typeof identity?.accountId === 'string' && identity.accountId) return identity.accountId;
  if (typeof identity?.subject === 'string' && identity.subject) return `access:${identity.subject}`;
  return null;
}

export function publicAccountCardFromRow(row) {
  return {
    cardId: row.card_id,
    name: row.name ?? null,
    hostname: row.hostname ?? null,
    address: row.address ?? null,
    firmwareVersion: row.firmware_version ?? null,
    buildNumber: row.build_number ?? null,
    projectId: row.project_id ?? null,
    projectTitle: row.project_title ?? null,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}
