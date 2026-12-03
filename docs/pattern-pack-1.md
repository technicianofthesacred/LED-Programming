# Pattern pack 1 (shape-1)

Ten patterns that use the shape of the piece: radius and angle around the
centre, and x/y position. None of them depends on the order of the lights along
a strip. Source: `lightweaver/src/lib/patternPack.js`. They are built-in
patterns (`isBuiltInPattern` is true) and are listed after the library.

| Pattern | What it answers | Listens to |
| --- | --- | --- |
| Petal Bloom | Petals open from the centre on a slow cycle, staggered so a wave goes round the piece | lows: petals open wider |
| Spiral Galaxy | Soft arms turning slowly round a warm core, faint star dust between | highs: more dust, brighter sparkle |
| Ring Tide | Rings born at the centre, drifting to the rim and fading | lows: rings brighter and thicker |
| Moire Interference | Two slowly wandering ripple sources multiplying into moire bands | mids: bands sharpen |
| Aurora Veil | Vertical curtains swaying across x, fading toward the bottom | lows: curtains lift higher and brighter |
| Fireflies | Up to 24 soft points drifting and blinking; about 8 awake in silence | highs: more of them wake |
| Rising Embers | Heat rising from the bottom, flickering tongues, a few sparks | lows: flames climb higher |
| Kaleido Flow | Slow fbm flow folded into one wedge and mirrored, so every wedge matches | mids: deeper saturation and brightness |
| Breathing Mandala | Concentric rings with a petal modulation, each copy a little behind the last | lows: deeper breath |
| Rain on Water | Drops at scattered points send expanding rings across calm water | the loudest of the three: more and brighter drops (one drop even in silence) |

Each has one to three knobs (folds or petals 3-12, scale, softness and so on).
Kaleido Flow rounds folds to an even count so the mirrored wedges meet cleanly
at the seam.

## The rule: sound changes how much, never how fast

`bass`, `mid` and `hi` only ever change size, brightness, density or contrast.
They never appear in a time, phase or rotation term, so a loud room cannot make
a piece speed up or jitter. With all three at zero every pattern is a complete,
calm picture, never dark. The test suite enforces this on the source: no single
statement may combine `t` with a value computed from sound. Where a motion needs
an amplitude (the mandala's breath), the amplitude scales brightness, not the
position of anything in time.

The patterns are also card-portable by construction: only sin, cos, noise, fbm
(three octaves at most), polar, fract, smoothstep, exp, sqrt and `randomF`
hashes; no per-pixel arrays, loops of at most 24 steps, no `Math.random`, no
clock. Points and drops are stateless functions of `t` and a hash, so a frame
depends only on its inputs.

## Trying them in Pattern Lab

1. Open Pattern Lab and pick one of the ten by name (the names
   are in the table above).
2. Press Play. Everything runs without sound.
3. Press Listen in the bar above the preview and allow the microphone. The
   button reads "Listening" while the preview hears the room through this
   computer's microphone; press it again to stop. If the microphone is refused,
   a line under the bar says so. Nothing is recorded or sent anywhere.

Sound reaches the preview with each frame request, not with the geometry, so
about 30 band updates a second do not resend the strips to the worker.

## What reaches the card

Today these patterns reach a card only as Pattern Lab recordings, not as live
playback. A recording is deterministic, so it carries no live sound. Note that
the recorder (`lwseqBake.js`) refuses any pattern whose source mentions bass,
mid or hi unless resolved offline audio lanes are supplied, which is the same
rule it applies to Bass Pulse and the other sound-driven library patterns. A
recording of a shape pattern therefore needs an analysed audio file for now.
Native playback of the pack on the card, with live sound, is a later firmware
step.
