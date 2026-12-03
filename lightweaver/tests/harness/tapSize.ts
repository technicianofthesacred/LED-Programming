// Control heights Studio ships (src/v3/v3-styles.css, --control-h / --lw-tap):
//   desktop 32px (Adrian, 2026-12-02: slim controls on desktop)
//   phones (≤640px) 36px (src/styles/lw-phone.css, Adrian 2026-11-23)
//   other touch screens 44px (pointer: coarse)
// tests/phone-shell.spec.ts pins the phone size exactly; other specs only
// need "no smaller than the smallest".
export const DESKTOP_TAP = 32;
export const PHONE_TAP = 36;
export const TOUCH_TAP = 44;
export const MIN_TAP = DESKTOP_TAP;
