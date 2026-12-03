# The card's own microphone

Firmware 1.3.2 lets a card hear the room by itself, with no Studio tab open.
Capability `cardMic: 1`. Adrian chose this on 2026-12-03 ("keep mic to be
enabled"), taken as yes to the INMP441 recommended in the patterns plan.

## Wiring an INMP441

| INMP441 | Card |
| --- | --- |
| VDD | 3.3 V |
| GND | GND |
| L/R | GND (left slot; tied to 3.3 V also works) |
| SCK | GPIO 39 |
| WS | GPIO 40 |
| SD | GPIO 42 |

Keep the wires short (under about 15 cm). GPIO 39, 40 and 42 are also on the LED
output menu: if the saved project drives an LED output or a control from any of
them, the card leaves the mic off and reports `mic: "pins-in-use"`.

## What the card does

- At start-up, only on a card playing its project (never under the blank-card
  beacon or safe discovery), it starts I2S at 16 kHz on its own task on core 0.
- Every 16 ms block becomes bass (low-pass 180 Hz), mid (band-pass 1 kHz) and
  hi (high-pass 4 kHz) levels, each placed between a slowly falling peak and a
  slowly rising floor with a 24 dB minimum span, so a quiet living room and a
  loud gallery both use the whole range and room hiss alone stays low.
  Code: `src/LightweaverMicBands.h`, tested by `tests/mic-bands.mjs`.
- A Studio tab that is sending levels wins while its packets are fresh; the mic
  takes over 300 ms after the tab stops. Sound still only changes how much,
  never how fast.
- With nothing wired the data pin reads flat. After about 2 s the card reports
  `mic: "absent"`, stops the task and frees the pins.

`/api/status` reports `mic` (`off`, `pins-in-use`, `failed`, `starting`,
`listening`, `absent`) and `soundSource` (`studio`, `card-mic`, `none`). Studio's
Listen button shows "The card is listening through its own microphone." when
the card reports `listening`.

## Not yet proven

On real hardware: the INMP441 levels in a real room, the CPU cost next to a
1500-LED shape look, and the flat-pin detection with the module unplugged.
