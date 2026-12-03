---
version: alpha
name: Lightweaver
description: >-
  LED installation controller for laser-cut art. Olive & Ochre: warm near-black
  grounds, low-saturation earth accents, the LED preview on the darkest step.
  Understated and refined; brightness is spent only on the lights themselves.
source: lightweaver/src/v3/v3-styles.css   # the master style file; values below mirror it
colors:
  background: "oklch(0.148 0.008 85)"     # --bg-app
  canvas: "oklch(0.115 0.005 85)"         # --bg-canvas: LED preview and drawing canvas
  surface: "oklch(0.182 0.010 88)"        # --bg-panel
  surface-2: "oklch(0.216 0.012 90)"      # --bg-elev
  surface-3: "oklch(0.254 0.014 90)"      # --bg-elev-2
  border: "oklch(0.288 0.012 90)"
  on-background: "oklch(0.925 0.014 90)"  # --text-hi
  on-surface-secondary: "oklch(0.755 0.014 88)"
  on-surface-dim: "oklch(0.620 0.014 85)"
  on-surface-faint: "oklch(0.545 0.013 82)"
  accent: "oklch(0.720 0.055 115)"        # olive: text, lines, small marks
  action-fill: "oklch(0.330 0.040 115)"   # main button: deep olive fill
  action-edge: "oklch(0.560 0.055 115)"
  action-ink: "oklch(0.880 0.045 112)"
  selected: "oklch(0.300 0.035 115)"      # chosen option in a set
  live: "oklch(0.765 0.075 80)"           # ochre: what is playing on the piece (--layer-1)
  focus: "oklch(0.820 0.060 100)"
  ok: "oklch(0.730 0.055 150)"
  warn: "oklch(0.745 0.075 70)"
  danger: "oklch(0.620 0.105 30)"
typography:
  body: { fontFamily: Hanken Grotesk, fontSize: 13px, lineHeight: 1.45 }
  data: { fontFamily: JetBrains Mono, fontSize: 11px }
  scale: { page-title: 22px, title: 18px, section: 15px, body: 13px, control: 13px, small: 12px, caption: 11px, micro: 10px }
rounded: { sm: 2px, md: 3px, lg: 5px }
spacing: { "1": 4px, "2": 8px, "3": 12px, "4": 16px, "6": 24px, "8": 32px, "12": 48px }
controls: { small: 28px, default: 32px, phone: 36px, touch: 44px (pointer: coarse only) }
components:
  button-primary: { backgroundColor: "{colors.action-fill}", textColor: "{colors.action-ink}", border: "1px {colors.action-edge}", rounded: "{rounded.sm}" }
  button-secondary: { backgroundColor: "{colors.surface-3}", textColor: "{colors.on-background}", border: "1px {colors.border}" }
  chip-selected: { backgroundColor: "{colors.selected}", textColor: "{colors.action-ink}", border: "1px {colors.action-edge}" }
---

# Design

<!-- impeccable:design-map -->
Name: Lightweaver
Direction: Olive & Ochre (approved 2026-12-02; chosen from ten directions, button treatment "deep olive fill")
Colors: background oklch(0.148 0.008 85), canvas oklch(0.115 0.005 85), accent olive oklch(0.720 0.055 115), action deep olive oklch(0.330 0.040 115), live ochre oklch(0.765 0.075 80) (+ more in the frontmatter)
Fonts: Hanken Grotesk (body, controls); JetBrains Mono (numbers and measurements). Both self-hosted from public/fonts so the card page works offline.
Spacing: 4 / 8 / 12 / 16 / 24 / 32 / 48
Radius: sm 2px, md 3px, lg 5px; pills and circles stay round
Don't:
- Don't use bright or saturated accents; nothing in the interface competes with the LEDs.
- Don't give one colour several jobs. Action, selected, focus, live and state each have their own token.
- Don't type a colour into a screen. Add or reuse a token in lightweaver/src/v3/v3-styles.css; the style guard test fails otherwise.
- Don't go neon, theatrical or ornamental.
Do:
- Do keep the LED preview on --bg-canvas, the darkest step.
- Do mark the one main action with the deep olive fill and edge; secondary buttons stay plain dark fills.
- Do keep controls slim on desktop (28/32px) and 44px only on touch screens.
- Do keep the interface dense, legible and out of the way.

## Change this → this changes

| Token in v3-styles.css | What changes |
|---|---|
| `--action-fill`, `--action-edge`, `--action-ink` | every main button (Pair this card, Set up this card, Save, Install, Play) |
| `--control-selected*` | every selected chip, segment and toggle (colour order, filters, view switches) |
| `--accent*` | olive text links, lines, small markers, layout highlights |
| `--layer-1` | the "live on the piece" colour and the first layer |
| `--bg-*`, `--border*`, `--text-*` | every ground, edge and text colour in Studio and on the card's page |
| `--focus-ring` | keyboard focus everywhere |

## Not yet on the master file

- The owner remote (`client.html`, `src/client/`) keeps its own cream-and-gold palette.
- Type sizes and corner radii now read from the master. Spacing (padding and gaps) is still typed per screen; the guard's ceilings only go down from here.
- Tap-size buttons (--lw-tap) follow --control-h: 32px desktop, 36px phone, 44px other touch screens (Adrian, 2026-12-02).

Map: .impeccable/surfaces/layout-inspector.md
