import { useCallback, useState } from 'react';
import { canChangeWifiOverUsb } from './usbCardHelloFollowUp.js';

// The quiet "Change Wi-Fi over USB" entry, shared by the flash screen and the
// Connection Center. A USB hello that says the card can change its Wi-Fi while
// it keeps its project is held here together with the serial port it came from,
// so the owner can start that change without picking the port a second time.

// What to hold for a hello: the hello and its port when the card can change
// Wi-Fi over USB, otherwise nothing.
export function heldUsbWifiChange(hello, port) {
  return canChangeWifiOverUsb(hello) ? { hello, port } : null;
}

// One pending hand-off from the Connection Center to the flash screen, where
// the USB Wi-Fi setup itself lives. The flash screen takes it once on mount.
let pendingHandoff = null;

export function stashUsbWifiChange(held) {
  pendingHandoff = held?.hello && held?.port ? held : null;
}

export function peekUsbWifiChange() {
  return pendingHandoff;
}

export function takeUsbWifiChange() {
  const held = pendingHandoff;
  pendingHandoff = null;
  return held;
}

// Holds the card a hello identified, when it can change Wi-Fi over USB.
// `initial` lets a screen start with a card handed over from another screen.
export function useUsbWifiChange(initial = null) {
  const [held, setHeld] = useState(initial);
  const hold = useCallback((hello, port) => setHeld(heldUsbWifiChange(hello, port)), []);
  const clear = useCallback(() => setHeld(null), []);
  return { held, hold, clear };
}
