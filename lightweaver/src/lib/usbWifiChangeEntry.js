import { usbWifiSetupMessage } from './usbCardHelloFollowUp.js';

// The quiet "Change Wi-Fi over USB" entry outside the flash screen. The flow
// itself (scan, choose, provision, roll back) stays on the flash screen; the
// Connection Center hands it the card its USB hello just identified.

export const USB_NEEDS_CHROME_NOTE = 'USB needs Chrome or Edge on a computer. This browser can still reach the card over Wi-Fi.';

// Offered only for a card that says it can change Wi-Fi over USB. Whether the
// card is on Wi-Fi or off it does not matter: the cable is how this is done.
export function offersWifiChangeOverUsb(hello) {
  return Boolean(hello?.cardId) && hello.usbWifiChange === true;
}

// One quiet line where the USB actions would be, for a browser with no Web Serial.
export function usbUnavailableNote({ hasSerial, hasKnownCard }) {
  return !hasSerial && hasKnownCard ? USB_NEEDS_CHROME_NOTE : '';
}

// "Choose the Wi-Fi for this card. Your project stays on it."
export function usbWifiChangeHint(hello) {
  return usbWifiSetupMessage(hello);
}

// A hello and its port, held in memory for one hand-off to the flash screen.
const HANDOFF_MAX_AGE_MS = 60_000;
let held = null;

export function holdUsbWifiChange({ hello, port }, now = Date.now()) {
  held = offersWifiChangeOverUsb(hello) && port ? { hello, port, at: now } : null;
  return held !== null;
}

export function takeUsbWifiChange(now = Date.now()) {
  const current = held;
  held = null;
  return current && now - current.at <= HANDOFF_MAX_AGE_MS ? { hello: current.hello, port: current.port } : null;
}
