import { usableCardStationIp } from './cardPostFlashNetwork.js';
import { selectPickerCard } from './cardPicker.js';

export const HELLO_WRONG_CARD_MESSAGE = 'A different card answered at that address.';

// Plain sentences for the card the USB hello just identified. No em dashes.
export function describeUsbHello(hello, releaseBuildNumber = null) {
  if (!hello?.cardId) return '';
  const stationIp = usableCardStationIp(hello.wifi?.stationIp);
  const parts = [`Lightweaver card ${hello.cardId}. Firmware ${hello.firmwareVersion}, build ${hello.buildNumber}.`,
    stationIp ? `On Wi-Fi at ${stationIp}.` : 'Not on Wi-Fi yet.'];
  if (Number.isSafeInteger(releaseBuildNumber) && releaseBuildNumber > hello.buildNumber) {
    parts.push(`Update ready: build ${releaseBuildNumber}.`);
  }
  return parts.join(' ');
}

// What the hello lets Studio do next. Wi-Fi first; USB Wi-Fi setup only for a
// card that reports it is eligible; otherwise point at the card's own network.
export function usbHelloNextStep(hello) {
  if (usableCardStationIp(hello?.wifi?.stationIp)) return 'connect-wifi';
  if (hello?.freshInstallEligible === true) return 'usb-wifi-setup';
  return 'join-card-network';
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
