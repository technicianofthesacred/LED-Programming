import { normalizeWifiHandoffHost } from './cardWifiHandoff.js';
import { blockSerialPort, quarantineSerialPort, serialPortCleanupState } from './flashConnection.js';

export const USB_WIFI_PROTOCOL = 'lightweaver-usb-wifi';
const PROTOCOL = USB_WIFI_PROTOCOL;
const MESSAGES = Object.freeze({
  ssid_not_found: 'The card could not find that Wi-Fi network. Check the network name, range, and 2.4 GHz availability.',
  authentication_failed: 'The access point rejected authentication. Check the Wi-Fi password and network security settings.',
  handshake_timeout: 'The Wi-Fi handshake timed out. Check signal strength, password, and access point settings; the card cannot determine which caused it.',
  connection_failed: 'The card could not complete the connection. It did not report a specific cause.',
  identity_mismatch: 'USB answered from a different card or firmware build. Reconnect the exact installed card before sending Wi-Fi details.',
  stale_boot: 'The card has not reported a new boot after installation. Restart the card and retry USB setup.',
  attempt_mismatch: 'The card returned a different Wi-Fi attempt. Retry setup on this exact card.',
  fresh_install_only: 'This card already has saved configuration. Use its local setup page to change Wi-Fi.',
  invalid_credentials: 'Enter a network name of up to 32 bytes and a valid Wi-Fi password (8–63 characters), or choose an open network.',
  persistence_failed: 'The card could not save its Wi-Fi candidate. Keep USB connected and retry.',
  busy: 'The card is busy. Wait a moment and retry.',
  unsupported: 'This firmware does not support Wi-Fi setup over USB. Use the card setup page.',
  timeout: 'The card did not answer over USB in time. Keep the cable connected and retry, or use the card setup page.',
  disconnected: 'USB disconnected. Reconnect the same card and retry, or use the card setup page.',
  port_releasing: 'USB is finishing an earlier card operation. Wait a moment and retry. If it stays busy, close and reopen the Studio tab, then select the exact card again.',
  port_unreleased: 'USB could not release this card. Close and reopen the Studio tab, then select the exact card again.',
});
export const PREVIOUS_WIFI_RESTORED = 'The card went back to its previous Wi-Fi, and your project is unchanged.';
const JOIN_STAGES =new Set(['association', 'ip', 'station', 'link']);
const CARD_NOTES = new Set([
  'router did not assign an IP address',
  'station association timed out',
  'station restart could not be confirmed',
  'station connection lost',
]);
function safeJoinDiagnostics(wifi) {
  return {
    stage: JOIN_STAGES.has(wifi?.failureStage) ? wifi.failureStage : '',
    driverReason: Number.isSafeInteger(wifi?.driverReason) && wifi.driverReason >= 0 && wifi.driverReason <= 65535
      ? wifi.driverReason : null,
    cardNote: CARD_NOTES.has(wifi?.lastError) ? wifi.lastError : '',
  };
}
export function usbWifiErrorMessage(code) { return MESSAGES[code] || 'USB setup could not complete. Keep the cable connected and retry, or use the card setup page.'; }
function failure(code) { return Object.assign(new Error(usbWifiErrorMessage(code)), { code }); }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function requestId() { return globalThis.crypto.randomUUID(); }
// The ESP32-S3's pinned HWCDC core has a 256-byte receive queue. The app
// drains at most 256 bytes per loop and its factory/blank loop waits 10 ms,
// so a whole authenticated JSON frame in one write can lose its tail before
// the parser sees a newline. Small writes spaced across loop ticks keep the
// exact same request and deadline without changing the card protocol.
export const SERIAL_WRITE_CHUNK_BYTES = 64;
export const SERIAL_WRITE_PACE_MS = 20;

// No HTTP, browser storage, logging, or event bus participates in this channel.
// Only this explicitly selected, freshly verified USB port receives secrets.
export async function openUsbWifiSession({ port, expected, openTimeoutMs = 12_000, requestTimeoutMs = 3_000,
  helloReadyTimeoutMs = 0 } = {}) {
  if (!port?.open || !expected?.cardId || !expected?.buildId || !expected?.firmwareVersion
    || !Number.isSafeInteger(expected?.buildNumber)) throw failure('identity_mismatch');
  const cleanupState = serialPortCleanupState(port);
  if (cleanupState) throw failure(cleanupState === 'failed' ? 'port_unreleased' : 'port_releasing');
  const startedAt = Date.now();
  const deadline = startedAt + openTimeoutMs;
  // Recovery may open the USB port before the restarted application's serial
  // handler reaches its main loop. Share the existing open budget with hello.
  const helloDeadline = helloReadyTimeoutMs > 0 ? startedAt + Math.min(openTimeoutMs, helloReadyTimeoutMs) : 0;
  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw failure('disconnected');
    // Native serial open can stay pending after a USB re-enumeration. Bound the
    // promise itself, not just retries after a rejected open.
    const opening = (async () => port.open({ baudRate: 115200 }))();
    let timer;
    const outcome = await Promise.race([
      opening.then(() => 'opened', () => 'retry'),
      new Promise(resolve => { timer = setTimeout(() => resolve('timed-out'), remainingMs); }),
    ]);
    clearTimeout(timer);
    if (outcome === 'opened') break;
    if (outcome === 'timed-out') {
      // If the platform eventually opens the timed-out port, release it so a
      // later software retry can select the same card again. Until then, a
      // second session must not race this late close on the same port.
      quarantineSerialPort(port, opening.then(() => port.close?.(), () => undefined),
        'USB serial port is still finishing an earlier open. Retry after it clears.');
      throw failure('disconnected');
    }
    await delay(Math.min(400, Math.max(0, deadline - Date.now())));
  }
  let reader, writer, closed = false, pending = null, buffer = '', identity = null, attempt = null;
  const rejectPending = code => { if (pending) { const p = pending; pending = null; clearTimeout(p.timer); p.reject(failure(code)); } };
  const close = async () => {
    if (closed) return;
    closed = true;
    rejectPending('disconnected');
    // Do not wait forever for a driver with stalled writes to release USB.
    try { await Promise.race([reader?.cancel(), delay(300)]); } catch { /* detached */ }
    try { void writer?.abort().catch(() => {}); } catch { /* detached */ }
    try { reader?.releaseLock(); } catch { /* detached */ }
    try { writer?.releaseLock(); } catch { /* detached */ }
    const closing = Promise.resolve().then(() => port.close());
    const closeOutcome = await Promise.race([
      closing.then(() => 'closed', () => 'failed'), delay(300).then(() => 'pending'),
    ]);
    if (closeOutcome === 'pending') quarantineSerialPort(port, closing,
      'USB serial port is still closing a previous Wi-Fi session. Retry after it clears.');
    else if (closeOutcome === 'failed') blockSerialPort(port);
  };
  const validate = reply => {
    if (reply.cardId !== expected.cardId || reply.firmwareVersion !== expected.firmwareVersion
      || reply.buildId !== expected.buildId || reply.buildNumber !== expected.buildNumber
      || typeof reply.bootId !== 'string' || !reply.bootId || reply.bootId.length > 96
      || (identity && reply.bootId !== identity.bootId)) throw failure('identity_mismatch');
    if (expected.previousBootId && reply.bootId === expected.previousBootId) throw failure('stale_boot');
    if (reply.usbWifiProvisioning !== true) throw failure('unsupported');
    if (!reply.ok) throw failure(Object.hasOwn(MESSAGES, reply.error) ? reply.error : 'unsupported');
    return reply;
  };
  try {
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 32_768) { buffer = ''; rejectPending('disconnected'); continue; }
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            let reply;
            try { reply = JSON.parse(line); } catch { continue; }
            if (!reply || typeof reply !== 'object' || !pending || reply.protocol !== PROTOCOL || reply.version !== 1
              || reply.id !== pending.id || reply.command !== pending.command) continue;
            const p = pending; pending = null; clearTimeout(p.timer); p.resolve(reply);
          }
        }
      } catch { /* Do not expose arbitrary serial data or exceptions. */ }
      rejectPending('disconnected');
    })();
  } catch { await close(); throw failure('disconnected'); }
  const request = async (command, payload = {}, { beforeSend, timeoutMs = requestTimeoutMs, keepOpenOnTimeout = false } = {}) => {
    if (closed) throw failure('disconnected');
    if (pending) throw failure('busy');
    const id = requestId();
    if (beforeSend) await beforeSend({ id, bootId: identity?.bootId || '' });
    if (closed) throw failure('disconnected');
    if (pending) throw failure('busy');
    const message = { protocol: PROTOCOL, version: 1, id, command, ...(identity ? {
      expectedCardId: identity.cardId, expectedBootId: identity.bootId,
      expectedFirmwareVersion: identity.firmwareVersion, expectedBuildId: identity.buildId,
      expectedBuildNumber: identity.buildNumber,
    } : {}), ...payload };
    const response = new Promise((resolve, reject) => {
      pending = { id, command, resolve, reject, timer: setTimeout(() => rejectPending('timeout'), timeoutMs) };
    });
    const frame = new TextEncoder().encode(JSON.stringify(message) + '\n');
    // Always attach the response rejection before awaiting writes, so a cable
    // removal during a write cannot leak an unhandled rejection or its input.
    try {
      // A hung writer must not hold the UI beyond the response deadline.
      // Stop before each remaining chunk if this request timed out, was
      // replaced, or its port was disconnected. Never retry a credential frame.
      void (async () => {
        try {
          for (let offset = 0; offset < frame.length; offset += SERIAL_WRITE_CHUNK_BYTES) {
            if (closed || pending?.id !== id) return;
            await writer.write(frame.subarray(offset, offset + SERIAL_WRITE_CHUNK_BYTES));
            if (offset + SERIAL_WRITE_CHUNK_BYTES < frame.length) await delay(SERIAL_WRITE_PACE_MS);
          }
        } catch {
          if (pending?.id === id) rejectPending('disconnected');
        } finally {
          frame.fill(0);
        }
      })();
      const reply = await response;
      return { reply: validate(reply), id };
    } catch (error) {
      if (['disconnected', 'identity_mismatch', 'stale_boot'].includes(error?.code)
        || (error?.code === 'timeout' && !keepOpenOnTimeout)) await close();
      throw error;
    } finally {
      frame.fill(0);
      if (Object.hasOwn(message, 'password')) message.password = '';
    }
  };
  try {
    let reply;
    while (true) {
      const remainingMs = helloDeadline - Date.now();
      if (helloDeadline && remainingMs <= 0) throw failure('timeout');
      try {
        ({ reply } = await request('hello', {}, {
          timeoutMs: helloDeadline ? Math.min(requestTimeoutMs, remainingMs) : requestTimeoutMs,
          keepOpenOnTimeout: Boolean(helloDeadline),
        }));
        break;
      } catch (error) {
        if (error?.code !== 'timeout' || !helloDeadline || Date.now() >= helloDeadline) throw error;
      }
    }
    const wifi = reply.wifi;
    const localAddress = wifi?.networkBindingsPending !== true && wifi?.joinFailed !== true
      ? normalizeWifiHandoffHost(wifi?.stationIp) : '';
    const stationIp = wifi?.transition === 'station' && wifi.transitionPending === false ? localAddress : '';
    // This address can open the card page. The LAN handoff still requires its
    // own exact status and acknowledgement before Studio can control the card.
    const handoffStationIp = wifi?.transition === 'handoff-ready' && wifi.transitionPending === true
      && wifi.apActive === true && Number.isInteger(wifi.handoffGeneration) && wifi.handoffGeneration > 0
      ? localAddress : '';
    identity = Object.freeze({ cardId: reply.cardId, bootId: reply.bootId, firmwareVersion: reply.firmwareVersion,
      buildId: reply.buildId, buildNumber: reply.buildNumber,
      freshInstallEligible: reply.freshInstallEligible === true,
      // Firmware 1.2.21+: Wi-Fi can be changed over this cable on a card that
      // holds a project, keeping the project and falling back to the previous
      // network if the new one does not join.
      usbWifiChange: reply.usbWifiChange === true,
      stationIp, handoffStationIp });
  } catch (error) { await close(); throw error; }
  const correlate = reply => {
    if (!attempt || reply.attemptId !== attempt.id || reply.wifi?.handoffGeneration !== attempt.generation) throw failure('attempt_mismatch');
    return reply;
  };
  const provision = async ({ ssid, password, openNetwork = false }, { onAttempt } = {}) => {
    const size = new TextEncoder().encode(ssid || '').length;
    if (size < 1 || size > 32 || /[\u0000-\u001f\u007f]/.test(ssid)
      || (!openNetwork && !/^[\x20-\x7e]{8,63}$/.test(password || ''))) throw failure('invalid_credentials');
    const { reply, id } = await request('provision', { ssid, password: openNetwork ? '' : password, clearPassword: openNetwork }, { beforeSend: onAttempt });
    if (reply.attemptId !== id || !Number.isSafeInteger(reply.wifi?.handoffGeneration) || reply.wifi.handoffGeneration < 1) throw failure('attempt_mismatch');
    attempt = { id, generation: reply.wifi.handoffGeneration };
    return reply;
  };
  const status = async () => correlate((await request('status')).reply);
  const awaitAttempt = async ({ timeoutMs = 40_000, pollMs = 600, onProgress } = {}, initialReply = null) => {
    let reply = initialReply || await status();
    const end = Date.now() + timeoutMs;
    while (!closed) {
      const ip = normalizeWifiHandoffHost(reply.wifi?.stationIp);
      if (ip && ['handoff-ready', 'station'].includes(reply.wifi?.transition) && !reply.wifi?.joinFailed) return { state: 'station', stationIp: ip, identity };
      if (reply.wifi?.joinFailed === true) {
        // A card that can change Wi-Fi puts its previous network back a moment
        // after the failure; ask once more so the owner hears that it did.
        if (identity.usbWifiChange === true && reply.wifi.previousRestored !== true) {
          await delay(1200);
          if (!closed) reply = await status();
        }
        return {
          state: 'failed',
          message: usbWifiErrorMessage(reply.wifi?.failureReason || 'connection_failed')
            + (reply.wifi?.previousRestored === true ? ` ${PREVIOUS_WIFI_RESTORED}` : ''),
          previousRestored: reply.wifi?.previousRestored === true,
          diagnostics: safeJoinDiagnostics(reply.wifi),
        };
      }
      if (Date.now() >= end) return { state: 'pending', message: 'The card has not finished joining. USB remains available; check the current attempt again, or use the card setup page.' };
      onProgress?.();
      await delay(pollMs);
      reply = await status();
    }
    throw failure('disconnected');
  };
  return {
    identity, close, provision, status,
    async resumeAttempt(saved, options = {}) {
      if (!saved || typeof saved.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(saved.id)
        || saved.bootId !== identity.bootId
        || (saved.generation != null && (!Number.isSafeInteger(saved.generation) || saved.generation < 1))) throw failure('attempt_mismatch');
      const reply = (await request('status')).reply;
      if (reply.attemptId !== saved.id || !Number.isSafeInteger(reply.wifi?.handoffGeneration)
        || reply.wifi.handoffGeneration < 1
        || (saved.generation != null && reply.wifi.handoffGeneration !== saved.generation)) throw failure('attempt_mismatch');
      attempt = { id: saved.id, generation: reply.wifi.handoffGeneration };
      return await awaitAttempt(options, reply);
    },
    awaitAttempt,
    async scan({ refresh = false } = {}) {
      const { reply } = await request('scan', { refresh });
      return { scanning: reply.scanning === true, networks: (Array.isArray(reply.networks) ? reply.networks : []).slice(0, 32).filter(n => typeof n.ssid === 'string' && n.ssid.length <= 32).map(n => ({ ssid: n.ssid, secure: n.secure !== false, rssi: Number(n.rssi) || 0 })) };
    },
    async join(credentials, options = {}) {
      const reply = await provision(credentials, { onAttempt: options.onAttempt });
      return await awaitAttempt(options, reply);
    },
  };
}
