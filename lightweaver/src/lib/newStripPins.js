import { CARD_HARDWARE_CAPABILITIES } from './cardRuntimeContract.js';
import { activeBoardGpios } from './gpioAssignments.js';

// The pins a new strip can be wired to, with the reason a pin is closed. It
// answers the same question as the pin list in the older New LED strip chooser
// (DrawModePanel), from the same ingredients, so the Add strip tray offers the
// same choices. Pure: pass in the wiring, the card's pin facts and the
// controller's controls.

export const DEFAULT_NEW_STRIP_PIN = 16;

export function newStripPinChoices({ wiring, wiringCard, controls, currentPin } = {}) {
  const outputs = wiring?.outputs || [];
  const supported = wiringCard?.supportedPins || CARD_HARDWARE_CAPABILITIES.supportedOutputPins;
  const available = wiringCard?.availablePins || supported;
  const maxOutputs = wiringCard?.maxOutputs ?? CARD_HARDWARE_CAPABILITIES.maxOutputs;
  const controlPins = new Set(activeBoardGpios([], controls).map(item => item.pin));
  const boardPins = new Map();
  const headerPositions = new Map();
  wiringCard?.profile?.groups?.forEach(group => group.pins.forEach((pin, index) => {
    if (!Number.isInteger(pin.gpio)) return;
    boardPins.set(pin.gpio, pin);
    if (group.kind === 'header') headerPositions.set(pin.gpio, `${group.name} pin ${group.start + index * group.step}`);
  }));
  const canCreateOutput = outputs.length < maxOutputs;
  const unavailability = pin => {
    if (!supported.includes(pin)) return 'Unavailable in card firmware';
    if (controlPins.has(pin)) return 'Used by a control';
    if (!available.includes(pin)) {
      const boardPin = boardPins.get(pin);
      return boardPin?.installation || boardPin?.detail || 'Unavailable on this board';
    }
    return '';
  };
  return [...new Set([
    ...CARD_HARDWARE_CAPABILITIES.supportedOutputPins,
    ...(Number.isInteger(currentPin) ? [currentPin] : []),
  ])].map(pin => {
    const inUse = outputs.some(output => output.pin === pin);
    const reason = unavailability(pin) || (!inUse && !canCreateOutput ? `Limit of ${maxOutputs} outputs` : '');
    return { pin, reason, note: pin !== currentPin && inUse ? 'Share this output' : headerPositions.get(pin) };
  });
}

// The pin the chooser starts on: the one asked for when it is open, otherwise
// the first open pin. Undefined when none is open.
export function defaultNewStripPin(choices, preferred = DEFAULT_NEW_STRIP_PIN) {
  return (choices.find(choice => choice.pin === preferred && !choice.reason)
    || choices.find(choice => !choice.reason))?.pin;
}
