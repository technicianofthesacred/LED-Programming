# Per-entry arrangements on the card, and the wall check

Plan, 2026-12-01. The Fable design pass (no code edits) ran against main a7c0f48, using
`lightweaver/tests/fixtures/real-card-project-2026-11-24.json` for byte measurements.

## Decision: zone sets, with looks naming a set and the set carrying the mirrors

Wire shape (cap 3968 bytes):

```json
"zones": [ ...set 0, exactly as today... ],
"zoneSets": [
  [ {"id":"layer-l3","r":[0,41]} ],
  [ {"id":"layer-l4","r":[0,11]}, {"id":"layer-l5","r":[11,5]},
    {"id":"layer-l6","mirrorOf":"line-l4","mirrorFlip":true,"r":[16,20]},
    {"id":"line-l4","sourceOnly":true,"r":[0,16]} ]
],
"looks": [ {"id":"fire","mode":"combo","zones":[...as today...]},
           {"id":"combo-aurora","mode":"combo","zoneSet":2,
            "zones":[{"id":"layer-l4","patternId":"fire"},{"id":"layer-l5","patternId":"ocean"}]} ]
```

- `look.zoneSet`: absent or 0 = `zones[]`; k = `zoneSets[k-1]`. Out of range is clamped to 0 on parse, rejected by strict validation.
- `r`: flat start,count pairs, 1..6 pairs. Set zones may carry `continuous`, `mirrorOf`, `mirrorFlip` (only when true), `sourceOnly`, `label` (defaults to id).
- A look with `zoneSet >= 1` carries appearance only: no `mirrorOf` in its zones, and mirror/source-only zones are not listed. Its mirrors come from the set.
- Set 0 is the first enabled entry's arrangement (`cardArrangementOf`), so a one-arrangement project is byte-identical to today.
- `LW_MAX_ZONE_SETS = 3` (four arrangements). Entries sharing an arrangement share a set.
- Capability `capabilities.lookZoneSets = 1`, `limits.zoneSets = 3`. Firmware 1.2.17 -> 1.2.18.
- Reject `zoneSets` together with `kaleidoscopeMappings` or `provisional`.

Measured: realistic 3-arrangement project 3075 B, heavy 3876 B. Rejected: a superset of zones (overlapping live zones break "apply to all zones" controls, measured larger); sets with full look zones (heavy case 4199 B, over).

## Firmware

- `LightweaverTypes.h`: `ZoneSetZone { String id; PixelRange ranges[6]; uint8_t rangeCount, mirrorSource, symmetryFlags; }`, `ZoneSetConfig { ZoneSetZone zones[LW_MAX_ZONES]; uint8_t zoneCount; }`, `RuntimeConfig.zoneSets[3]` + `zoneSetCount`, `LookConfig.zoneSet`. ZoneConfig (96) and LookZoneConfig (68) unchanged; pin sizeof(ZoneSetZone).
- `LightweaverZoneSymmetry.h`: `LW_LOOK_ZONE_SETS_VERSION`, `LW_MAX_ZONE_SETS`, `lwApplyZoneSet(live, liveCount, set, count)` (copies id, ranges, mirror, flags; resets appearance), flat-range decoder.
- `LightweaverStorage.cpp`: parse `zoneSets` after `zones` and resolve each set's mirrors within it; `look.zoneSet`; strict validation (counts, unique ids per set, bounds, mirrors per set, look zone refs against the look's own set, no `mirrorOf` on set looks); capability and limit in status.
- `main.cpp`: runtime-only `baseZoneSet` captured in `applyRuntimeConfig`, `activeZoneSet`. In `applyLookToRuntimeZones`, after `removeActiveClientPatternOverrides` and before `resolveActiveZoneMirrors`: swap to the look's set (or base) when it differs, blank `leds`, reset per-zone pattern state. `resolveActiveZoneMirrors` skips look overrides when `look->zoneSet != 0`. Sequence looks skipped. Look switches fade to the 6% floor first (`playlistAdvanceToIndex`, `fadeTo` blocks), so no swap mid-fade. `zoneSet` in `/api/status` and `runtimeZonesJson`.

## Studio

- `cardArrangement.js`: factor the body of `arrangementCardZones` to take an explicit grouping; `arrangementCardZoneSets(...)` -> set 0 plus up to 3, entry->set map, lean `lookZones` per set; error `arrangement-set-limit`.
- `cardRuntimeProject.js`: input `cardCapabilities`; only when `lookZoneSets >= 1` and enabled entries name more than one arrangement, emit `zoneSets` and give each look `zoneSet` and lean zones. Otherwise today's path.
- `cardRuntimeContract.js` (+ `packages/lightweaver-contract/card-hardware.json`, firmware contract header), `cardStoragePayload.js` (compact form), `cardIdentity.js`, `cardPushClient.js` backstop, `CardPushControl.jsx` (pass `before.capabilities`), `cardProjectResolver.js`.
- `tests/harness/cardSimulator.ts`: capability, accept and validate `zoneSets`.
- Old cards: no capability -> today's body; no refusal.

## Wall check

- `GET /api/frame?start=0&count=N` (octet-stream): 20-byte header `LWF1`, flags (streaming, blackout, sequence, mid-fade), lookIndex, zoneSet, fadeScale, totalPixels, start, count, millis, frame counter; then count*3 RGB of logical `leds[]` after mirrors, before brightness/gamma/colour order/power limit. count <= 2048. CORS and OPTIONS like `/api/zones`, GET only, no owner session. Capability `frameReadback: 1`.
- `lib/wallCheck.js`: status, zones, frame, status (retry 3x on change, mid-fade or streaming); structure exact against Studio's compile for the playing entry's arrangement; mirror pixels exact under `mirrorSource(k, n, m, flip)`; static looks only: per-zone mean colour within a tolerance. One-sentence result.

## Risks

- `makeCardRuntimePackage` may strip unknown keys.
- Adoption via `/api/zones` sees the active set; read `zoneSet`, ignore non-zero.
- Size pre-check at `CardPushControl.jsx:410` runs before card evidence exists.
