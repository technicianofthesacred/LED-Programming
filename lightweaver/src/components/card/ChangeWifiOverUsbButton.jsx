import React from 'react';
import { CHANGE_WIFI_OVER_USB_LABEL } from '../../lib/usbCardHelloFollowUp.js';

// The one quiet entry for changing a card's Wi-Fi over USB. The project stays
// on the card; only the Wi-Fi keys change.
export function ChangeWifiOverUsbButton({ onClick, disabled = false, hint = false }) {
  return (
    <>
      <button className="btn" type="button" data-testid="usb-hello-change-wifi" onClick={onClick} disabled={disabled}>
        {CHANGE_WIFI_OVER_USB_LABEL}
      </button>
      {hint && <p className="note">Your project stays on it.</p>}
    </>
  );
}
