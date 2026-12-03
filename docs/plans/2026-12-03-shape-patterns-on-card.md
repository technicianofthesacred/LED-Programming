# Shape patterns and sound levels on the card (step 2)

Adrian chose "Start the card update" on 2026-12-03. Direction: [the patterns plan doc](https://claude.ai/artifact/XEXT4jZG51t8qPNVhJnAjR). Pack 1 itself shipped in PR 631 (`lightweaver/src/lib/patternPack.js`). Planned against e2d828c, firmware 1.2.21. Sizes and timings are estimates until measured on the bench.

## Facts the plan rests on
- The card renders at 30 fps (`DEFAULT_RENDER_FPS`, `LightweaverTypes.h`).
- The card's only palette is `NativeRecipe.palette[8]` (`LightweaverRecipe.h`); shape looks reuse it.
- HTTPS Studio cannot open `ws://card:81` (mixed content). Its paths are the card-page bridge (relays to WS) or direct HTTP with Private Network Access.
- `renderPixelFrame` normalises with one range, `(x - minX) / max(w, h)` (`frameEngine.js`). The card copies this exactly; on a non-square piece the polar origin (0.5, 0.5) is off the short axis's centre in both.
- The Patterns library is `CARD_PATTERN_BANK` only; the pack is in `patternRegistry.js` and Pattern Lab.

## 1. LED position table
Format `LWPOS1`, little-endian: 32-byte header (`"LWPOS\1"`, `u16 count`, `u16 flags`, 22 reserved zero bytes), then `count` x `{u16 x, u16 y}` (value/65535 = 0..1). `0xFFFF,0xFFFF` = inactive pixel, drawn black. 1500 LEDs is about 6 KB. Radius and angle are computed on the card at load.

Stored in the media store as `/positions/<sha256>.lwpos`, uploaded through `/api/media/begin|chunk|commit|read` with the existing media guards. `LightweaverMedia.cpp` gains a second file kind; `LightweaverMediaStorePolicy.h` gains `lwMediaPathInPositions`; it counts in the 640 KiB budget and is not evicted while the running config names it.

Config root gains `"shapeMap":{"sha":"<64 hex>","n":<count>}` (about 90 bytes). Content-addressed, so a stale file is never named. At load the card checks `n == totalPixels`, size and SHA, else the map is missing. One table per project: logical order comes from wiring, not arrangement; mirror zones copy their source as in the preview.

Studio: new `lib/cardShapeMap.js` `buildShapeMap({ strips, compiledWiring })`, ordered by `pixelsInPlaybackOrder(compiled)` (`wiringCompiler.js`), coordinates from a helper exported by `frameEngine.js` that `renderPixelFrame` also uses (`patternX ?? x`, `getNormBounds` over visible strips). Reversed segments are reversed on the card at load (helper extracted from `mapColorJourneyPhasesToLogical`, `LightweaverStorage.cpp`).

Failure: Studio refuses the save with "This pattern needs the piece's layout. Draw the strips in Layout first." The card plays a calm 1D palette drift for a shape look with no valid map and reports `shapeMap:"missing"` in `/api/status`.

## 2. Native port
New `firmware/lightweaver-controller/src/LightweaverShapePatterns.{h,cpp}`, Arduino-free so the host test needs no stubs. `shapePrepare(id, tSeconds, params, bands, ShapeFrame&)` computes every time term once per frame in double, reduced before becoming float; ten per-pixel functions take `ShapePixel{x,y,r,a}`, the frame, params, palette and bands.

Wire form: `NativeRecipeKind::Shape` with `ShapeRecipe{ uint8_t shapeId; float params[2]; }` inside the existing union (check `LookConfig` size pins). JSON `nativeRecipe:{version:1, kind:"shape", id, shape:"petal-bloom", params:[a,b], palette:[<=8 hex]}`; look `mode:"procedural"`, `preset:<entry id>`, the colour-journey route in `cardRuntimeProject.js`. Rendered from `renderNativeRecipe` in `LightweaverPatterns.cpp`, map indexed by `context->globalStart + pixel`, time from `mods.patternClockMs` so speed and tuning keep working.

Portable hash on both sides: new builtins in `patterns.js` (`hrand`, `hnoise`, `hfbm`) on lowbias32 integer hashing (`Math.imul`); the pack switches to them, the library and every recording stay untouched, and `patternPack.test.js` forbids `noise(`, `fbm(`, `randomF(` in the pack.

Budget: 1500 px at 30 fps, target 8 us per pixel. Fireflies needs hoisted particles, an early-out and a 256-entry `exp` table. `/api/status` reports `shapeRenderMicros`. The second core is the fallback, not v1. Map capped at 16384 px in PSRAM.

Parity: `firmware/lightweaver-controller/tests/shape-pattern-parity.{mjs,cpp}`, built like `kaleidoscope-render-golden.mjs`. 24x24 grid quantised to u16; t in {0, 7.3, 61, 3600, 250000}; bands {0, 0.5, 1}; default and extreme params; two palettes. Max 8/255 per channel, 99.9% of samples within 2/255. `ShapeFrame` must be bit-identical for bands 0 and 1 (sound never changes speed).

## 3. Sound levels
Capability `soundLevels: 1`. Levels bass, mid, hi as u8. WS :81 binary, 8 bytes `'L','S',1,seq,bass,mid,hi,0`, 30 Hz; the card page bridge relays `type:'levels'` over its WS; HTTP fallback `POST /api/sound/levels` `{"l":[b,m,h]}`, 64-byte cap, exact-write headers, no owner capability, 10 Hz. Header-only `LightweaverSoundLevels.h`: last packet is the target, 0 after 300 ms without one, one-pole attack 60 ms and release 200 ms, silent in about 0.9 s. Never stored. `renderCurrentLook` ticks it once per frame; 1D patterns ignore it.

## 4. Studio
Capabilities `shapePatterns: 1` and `soundLevels: 1` in the firmware capability blocks, `cardIdentity.js` and the practice card. `lib/shapePatternNative.js` `compileShapeNativeRecipe`; root `shapeMap` only when a shape look exists; `cardRuntimeContract.js` accepts `kind:"shape"`; the map uploads before the config save. Old cards: `CardPushError('shape-unsupported', 'Update this card to play shape patterns.')`. Library: `SHAPE_CARD_PATTERNS` in `cardPatternBank.js` with `requiresCapability: 'shapePatterns'`, a Shape group using the shape tiles. Listen in the Patterns header when the open look listens, feeding the preview and `lib/cardSoundLevels.js`; without the capability: "Update this card to hear the room."

## 5. Order
Studio chunks merge as they finish, gated on capability. Firmware chunks stay on one branch, iterated with bench dev builds, released once as 1.3.0 with Adrian's go (`npm run firmware:release` also carries the waiting card-name-bridge).

1. S1 portable hash (Studio).
2. S2 shape map builder (Studio).
3. F1 shape maths and parity harness (host-only firmware).
4. F2 map storage and load.
5. F3 recipe kind, render hook, capability, 1D fallback.
6. F4 sound levels.
7. S3 compile, gate, upload.
8. S4 library group and Listen.
9. Release 1.3.0 and physical proof (`/api/frame` read-back against Studio, `shapeRenderMicros`).

Estimated impact: +25 to 40 KB flash on a 2.71 MB app; 16 bytes per pixel in PSRAM.

## Decided by default (Adrian can overrule)
- v1 sound needs an open Studio tab with the microphone; otherwise the calm version plays.
- The off-centre polar origin on non-square pieces stays, card matching preview.
- Shape looks follow the look's existing mirror choice.
- Parity tolerance 8/255.
