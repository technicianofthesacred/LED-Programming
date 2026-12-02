import { usableCardStationIp } from './cardPostFlashNetwork.js';
import { selectPickerCard } from './cardPicker.js';

export const HELLO_WRONG_CARD_MESSAGE = 'A different card answered at that address.';

// Plain sentences for the card the USB hello just identified. No em dashes.
export function describeUsbHello(hello, releaseBuildNumber = null) {
  if (!hello?.cardId) return '';
  const stationIp = usableCardStationIp(hello.wifi?.stationIp);
  // The card's own name stands in for the generic "Lightweaver card" when set.
  const who = typeof hello.cardName === 'string' && hello.cardName.trim()
    ? `${hello.cardName.trim()} (${hello.cardId})` : `Lightweaver card ${hello.cardId}`;
  const parts = [`${who}. Firmware ${hello.firmwareVersion}, build ${hello.buildNumber}.`,
    stationIp ? `On Wi-Fi at ${stationIp}.` : 'Not on Wi-Fi yet.'];
  // Only a card that says whether it holds a project is described. An older
  // card sends nothing here, and silence is not "no project".
  if (hello.hasProject === true) {
    const name = typeof hello.projectName === 'string' ? hello.projectName.trim() : '';
    parts.push(name ? `Plays ${name}.` : 'Plays a project.');
  } else if (hello.hasProject === false) {
    parts.push('No project on it yet.');
  }
  if (Number.isSafeInteger(releaseBuildNumber) && releaseBuildNumber > hello.buildNumber) {
    parts.push(`Update ready: build ${releaseBuildNumber}.`);
  }
  return parts.join(' ');
}

// What the hello lets Studio do next. Wi-Fi first; USB Wi-Fi setup only for a
// card that reports it is eligible; otherwise point at the card's own network.
// `changeWifi` is the owner asking to change the Wi-Fi of a card that is already
// on it. Wi-Fi can be set or changed over USB on a card that holds a project only
// when the card says so (`usbWifiChange`); an older card keeps today's behaviour.
export function usbHelloNextStep(hello, { changeWifi = false } = {}) {
  if (changeWifi && hello?.usbWifiChange === true) return 'usb-wifi-setup';
  if (usableCardStationIp(hello?.wifi?.stationIp)) return 'connect-wifi';
  if (hello?.freshInstallEligible === true) return 'usb-wifi-setup';
  if (hello?.usbWifiChange === true) return 'usb-wifi-setup';
  return 'join-card-network';
}

// True when the card can change its Wi-Fi over USB while it is already on Wi-Fi:
// what the quiet "Change Wi-Fi over USB" entry offers.
export function canChangeWifiOverUsb(hello) {
  return hello?.usbWifiChange === true && Boolean(usableCardStationIp(hello?.wifi?.stationIp));
}

export const CHANGE_WIFI_OVER_USB_LABEL = 'Change Wi-Fi over USB';

// What the Wi-Fi setup screen says once the card is verified. A card that holds
// a project says it stays; a blank card keeps the original sentence.
export function usbWifiSetupMessage(hello) {
  return hello?.freshInstallEligible === true || hello?.usbWifiChange !== true
    ? 'Exact card and firmware verified. Choose a network or enter its name.'
    : 'Choose the Wi-Fi for this card. Your project stays on it.';
}

// Connect over Wi-Fi to the address the card reported over USB. The Wi-Fi
// reply must carry the same card id: selectPickerCard probes the address with
// the USB card id as the expected id and pairs nothing on a mismatch.
export async function connectHelloCardOverWifi(hello, { select = selectPickerCard, signal } = {}) {
  const host = usableCardStationIp(hello?.wifi?.stationIp);
  if (!host || !hello?.cardId) return { ok: false, reason: 'no-address', message: '' };
  const result = await select({ id: hello.cardId, host }, { connect: true, signal });
  if (result?.ok && result.connected) return { ok: true, host, card: result.card };
  if (result?.reason === 'wrong-card' || result?.reason === 'identity-missing') {
    return { ok: false, reason: 'wrong-card', host, message: HELLO_WRONG_CARD_MESSAGE };
  }
  if (result?.reason === 'cancelled') return { ok: false, reason: 'cancelled', host, message: '' };
  return { ok: false, reason: result?.reason || 'not-reached', host,
    message: `Studio could not reach the card at ${host} yet. Check that this device is on the same Wi-Fi.` };
}
