# Lightweaver — product context

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Studio prioritizes artists who also install their own illuminated artwork. They design layouts and looks at a computer, then work beside the piece to wire, commission, verify, and maintain it. Installers and customers also use setup and project tools. Gallery visitors use the separate scene selector served by the card.

## Product direction

I want Lightweaver to take an illuminated artwork from its geometry through to how it moves in a gallery. I can map and wire the piece, create looks for individual sections, and sequence them into a show that plays reliably. I also want room to develop more advanced lighting modules over time: custom pattern code, evolving and layered effects, and lighting that responds to sound. I should be able to develop a module on one artwork and reuse it on another.

Use [Pattern Lab](docs/pattern-lab-advanced-user-guide.md) and the [audio mapping reference](docs/mandala-audio-mapping.md) for the existing authoring and sound work.

## Current outcome

Take one real artwork from layout and wiring through to a timed playlist of built-in looks saved to the ESP32-S3 card’s onboard storage. Verify on the actual lights that the looks play on the intended sections, each cue holds for the set duration, and the playlist loops. Confirm playback continues through a Wi-Fi outage and starts on its own after a power cycle. After each interruption, verify that Studio regains control and reads back the same saved project and playlist.

MicroSD work and baked audio are paused. Live microphone response is deferred to a future hardware pass.

Record the exact Studio and card firmware builds with the bench results. See the [roadmap](docs/roadmap.md#phase-1b-make-the-ordinary-project-journey-coherent) and the [project read-back and recovery checks](docs/deployment-checklist.md#live-erased-card-acceptance) for reference.

## Positioning

Lightweaver takes an illuminated artwork from its geometry and wiring through to a verified show on a standalone Lightweaver card. The artist can design against the actual piece, then leave the installed show running locally in the gallery.

## Operating Context

- In the studio, the artist draws or imports artwork, lays out strips, sets pixel counts and wiring, creates section-level looks, and arranges them into a timed playlist.
- At the installation, the artist uses the web Studio to commission the card and verifies the result on the physical lights. The public Studio runs at [led.mandalacodes.com](https://led.mandalacodes.com). Card commands run over the local connection or the verified card-page bridge.
- To resume editing on another computer, save the project to the online library and wait for Studio to confirm sync. Browser saves and portable project files provide local recovery and transfer paths.
- In the gallery, the ESP32-S3 card runs the installed show from onboard storage and serves its own scene selector.

## Capabilities and Constraints

- Studio supports artwork layout, wiring, looks, timed playlists, and custom pattern authoring in Pattern Lab.
- An online project save and an installation on the card are separate outcomes. Studio confirms each using the corresponding storage or card response.
- The deployed playback architecture uses the standalone Lightweaver card. Raspberry Pi, WLED, and Art-Net are deferred integration paths.

## Evidence on Hand

- [Studio workflow and ownership](docs/roadmap.md#phase-1b-make-the-ordinary-project-journey-coherent) records the normal project journey.
- [Deployment checklist](docs/deployment-checklist.md#live-erased-card-acceptance) records which acceptance checks need a physical card and visible lights.
- [Project compatibility notes](docs/studio-project-compatibility.md) describe recovery behavior, portable project versions, and archived fixtures.

## Product Principles

1. Prioritize the workflow of the artist who designs and installs the piece.
2. Keep gallery playback local to the installed card so it can continue without internet or an open Studio browser.
3. Make it clear where the editable project is saved and which revision the card is running.
4. Verify an installation on the actual lights. Record the Studio and firmware builds alongside the bench result.

## Design Context

### Brand Personality
**Artistic. Refined. High-tech.** The reference is "software that works really well, easy to read, easy to use — doesn't stand out." Function-first. Clean and polished, but the tool itself gets out of the way so the *work* (the LED art) is the focus. Think pro creative tooling (DaVinci Resolve's UI chrome, Ableton's info-density, Figma's restraint) — not marketing-site flair.

### Aesthetic Direction
- **Dark theme is the default** — operator tool sitting next to vivid LED output; neutral dark surroundings let the preview pop and avoid eye fatigue in dim installation spaces. Offer a light mode for daytime studio use.
- **Cool-tinted neutrals** (hue ~260) already in place — keep this; it subconsciously cohered the UI to the LED/tech context without being "cyberpunk."
- **Restrained accent use** — one accent color doing real work (selection, active state, destructive confirms), not sprinkled decoratively.
- **Information density over whitespace** — this is a professional tool, not a landing page. Compact rows, tight line-heights in panels, generous space only where hierarchy demands it.
- **No ornament** — no gradient text, no stripe borders, no glassmorphism as decoration, no icon-above-every-heading. If it doesn't serve function or hierarchy, it shouldn't ship.

### Anti-references
- Marketing-site aesthetics (hero gradients, oversized type, centered everything).
- "Designy" creative tools that sacrifice legibility for vibe.
- The AI-generated-dashboard look: cyan-on-dark, neon purple→blue gradients, glowing cards.
- Inter + Instrument Serif reflex pairing (too common — see font choice below).

### Design Principles
1. **Function first, ornament never.** Every visual decision must earn its place by improving legibility, scannability, or state awareness.
2. **The preview is the hero.** UI chrome exists to frame the LED preview and pattern editors; it should never compete for attention.
3. **Dense but legible.** Prefer more information visible at once over generous padding. Use weight, color, and spacing contrast — not whitespace — to create hierarchy.
4. **One accent, used sparingly.** Accents signal state (selected, active, destructive), not decoration. If everything is emphasized, nothing is.
5. **Consistent tokens end-to-end.** No hard-coded `#fff` / `#000` / `rgba()` values — everything flows through the OKLCH palette so themes and tweaks stay coherent.

### Typography direction
Current pairing (Inter + Instrument Serif + JetBrains Mono) sits on the reflex-reject list. Replace with a distinctive trio that fits a pro creative tool:
- **UI/body**: a neo-grotesque with strong numerals and tight metrics — candidates: **Söhne**, **ABC Diatype**, **Neue Haas Grotesk**, or free alternatives **General Sans**, **Geist Sans**, **Manrope**. Avoid Inter/DM Sans/Plus Jakarta/Outfit.
- **Mono**: something with character for the code editor — **Berkeley Mono**, **Commit Mono**, **Geist Mono**, or **Monaspace Neon**. Avoid JetBrains Mono / IBM Plex Mono / Space Mono.
- **Display** (sparingly, for branded surfaces only): optional; prefer no display face in the tool itself — keep it single-family for operator mode.

### Theme
Dark default, light mode available. Both use the same cool-tinted (h≈260) neutral palette; only lightness flips.
