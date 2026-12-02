import { blockSerialPort, quarantineSerialPort, serialPortCleanupState } from './flashConnection.js';
import {
  SERIAL_WRITE_CHUNK_BYTES, SERIAL_WRITE_PACE_MS, USB_WIFI_PROTOCOL,
} from './usbWifiProvisioning.js';

const CARD_ID = /^lw-[a-f\d]{12}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][\w.+-]*)?$/;
const RESEND_MS = 900;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function newId() { return globalThis.crypto.randomUUID(); }

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

// What the card says it plays and what it is called. Every field is additive:
// a card on older firmware sends none of them, and absent means unknown, never
// "no project". hasProject stays null until the card says so.
function readCardSummary(reply) {
  return {
    projectId: text(reply.projectId, 64),
    projectName: text(reply.projectName, 48),
    projectRevision: Number.isSafeInteger(reply.projectRevision) && reply.projectRevision >= 0 ? reply.projectRevision : null,
    projectFingerprint: text(reply.projectFingerprint, 96),
    hasProject: typeof reply.hasProject === 'boolean' ? reply.hasProject : null,
    cardName: text(reply.cardName, 32),
    // Wi-Fi can be changed over this cable on a card that already holds a
    // project. Only an explicit true from the card turns it on.
    usbWifiChange: reply.usbWifiChange === true,
  };
}

function readIdentity(reply, ids) {
  if (!reply || typeof reply !== 'object' || reply.protocol !== USB_WIFI_PROTOCOL || reply.version !== 1
    || reply.command !== 'hello' || !ids.has(reply.id) || reply.ok !== true) return null;
  if (typeof reply.cardId !== 'string' || !CARD_ID.test(reply.cardId)) return null;
  if (typeof reply.bootId !== 'string' || !reply.bootId || reply.bootId.length > 96) return null;
  if (typeof reply.firmwareVersion !== 'string' || !SEMVER.test(reply.firmwareVersion)) return null;
  if (!Number.isSafeInteger(reply.buildNumber)) return null;
  const wifi = reply.wifi && typeof reply.wifi === 'object' ? reply.wifi : {};
  return Object.freeze({
    ...readCardSummary(reply),
    cardId: reply.cardId,
    bootId: reply.bootId,
    firmwareVersion: reply.firmwareVersion,
    buildId: typeof reply.buildId === 'string' ? reply.buildId.slice(0, 64) : '',
    buildNumber: reply.buildNumber,
    freshInstallEligible: reply.freshInstallEligible === true,
    wifi: Object.freeze({
      stationIp: typeof wifi.stationIp === 'string' ? wifi.stationIp.slice(0, 45) : '',
      transition: typeof wifi.transition === 'string' ? wifi.transition.slice(0, 32) : '',
      apActive: wifi.apActive === true,
    }),
  });
}

/**
 * Ask the running Lightweaver firmware who it is over USB, with no expected
 * identity. Sends only the `hello` command (never credentials). Resolves a
 * frozen identity, or null when nothing valid answers in time: a blank board
 * or one in the bootloader stays silent, and the caller falls back to the
 * slower flash-read inspection. The port is closed on every path.
 */
export async function helloUsbCard({ port, timeoutMs = 2500 } = {}) {
  if (!port?.open || serialPortCleanupState(port)) return null;
  const deadline = Date.now() + timeoutMs;
  let reader, writer, closed = false, done = false;
  const ids = new Set();
  let settle;
  const result = new Promise(resolve => { settle = resolve; });
  const finish = value => { if (!done) { done = true; settle(value); } };

  const close = async () => {
    if (closed) return;
    closed = true;
    try { await Promise.race([reader?.cancel(), delay(300)]); } catch { /* detached */ }
    try { void writer?.abort().catch(() => {}); } catch { /* detached */ }
    try { reader?.releaseLock(); } catch { /* detached */ }
    try { writer?.releaseLock(); } catch { /* detached */ }
    const closing = Promise.resolve().then(() => port.close());
    const outcome = await Promise.race([
      closing.then(() => 'closed', () => 'failed'), delay(300).then(() => 'pending'),
    ]);
    if (outcome === 'pending') quarantineSerialPort(port, closing,
      'USB serial port is still closing after a card check. Retry after it clears.');
    else if (outcome === 'failed') blockSerialPort(port);
  };

  let opened = false;
  try {
    // Native serial open can stay pending; bound the promise itself.
    const opening = (async () => port.open({ baudRate: 115200 }))();
    let timer;
    const outcome = await Promise.race([
      opening.then(() => 'opened', () => 'failed'),
      new Promise(resolve => { timer = setTimeout(() => resolve('timed-out'), Math.max(0, deadline - Date.now())); }),
    ]);
    clearTimeout(timer);
    if (outcome === 'timed-out') {
      quarantineSerialPort(port, opening.then(() => port.close?.(), () => undefined),
        'USB serial port is still finishing an earlier open. Retry after it clears.');
      closed = true;
      return null;
    }
    if (outcome !== 'opened') { closed = true; return null; }
    opened = true;
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        while (!closed) {
          const { value, done: eof } = await reader.read();
          if (eof) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 32_768) buffer = buffer.slice(-4096);
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            let reply;
            try { reply = JSON.parse(line); } catch { continue; }
            const identity = readIdentity(reply, ids);
            if (identity) { finish(identity); return; }
          }
        }
      } catch { /* arbitrary serial data is never surfaced */ }
      finish(null);
    })();

    const send = async () => {
      const id = newId();
      ids.add(id);
      const frame = new TextEncoder().encode(JSON.stringify({
        protocol: USB_WIFI_PROTOCOL, version: 1, id, command: 'hello',
      }) + '\n');
      try {
        for (let offset = 0; offset < frame.length; offset += SERIAL_WRITE_CHUNK_BYTES) {
          if (closed || done || Date.now() >= deadline) return;
          await writer.write(frame.subarray(offset, offset + SERIAL_WRITE_CHUNK_BYTES));
          if (offset + SERIAL_WRITE_CHUNK_BYTES < frame.length) await delay(SERIAL_WRITE_PACE_MS);
        }
      } catch { finish(null); }
    };
    // A card that has just enumerated may not be in its main loop yet, so the
    // same hello is repeated (fresh id each time) until the deadline.
    void (async () => {
      while (!done && !closed && Date.now() < deadline) {
        await send();
        await delay(RESEND_MS);
      }
    })();
    let timeoutTimer;
    const timeout = new Promise(resolve => { timeoutTimer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); });
    try { return await Promise.race([result, timeout]); } finally { clearTimeout(timeoutTimer); }
  } catch {
    return null;
  } finally {
    done = true;
    if (opened) await close();
  }
}
