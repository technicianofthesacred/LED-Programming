---
version: alpha
name: Lightweaver
description: >-
  LED installation controller for laser-cut art. A pro creative tool that gets
  out of the way — cool-tinted dark minimalism, dense but legible, one accent
  used sparingly. The preview is the hero; the chrome is invisible.
colors:
  primary: "oklch(74% 0.13 210)"
  primary-alt: "oklch(80% 0.13 70)"
  background: "oklch(16% 0.008 260)"
  surface: "oklch(20% 0.010 260)"
  surface-2: "oklch(24% 0.012 260)"
  surface-3: "oklch(28% 0.014 260)"
  border: "oklch(30% 0.012 260)"
  border-strong: "oklch(36% 0.014 260)"
  on-background: "oklch(96% 0.004 260)"
  on-surface-secondary: "oklch(78% 0.006 260)"
  on-surface-dim: "oklch(66% 0.008 260)"
  on-surface-faint: "oklch(54% 0.008 260)"
  preview-bg: "oklch(8% 0.006 260)"
  danger: "oklch(64% 0.20 25)"
  mint: "oklch(78% 0.15 155)"
typography:
  display:
    fontFamily: Geist
    fontSize: 1.75rem
    fontWeight: 500
    lineHeight: 1.2
  xl:
    fontFamily: Geist
    fontSize: 1.25rem
    fontWeight: 500
  lg:
    fontFamily: Geist
    fontSize: 1rem
    fontWeight: 400
  body:
    fontFamily: Geist
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.5
  sm:
    fontFamily: Geist
    fontSize: 0.6875rem
    fontWeight: 400
  data:
    fontFamily: Geist Mono
    fontSize: 0.8125rem
    fontWeight: 400
  micro:
    fontFamily: Geist Mono
    fontSize: 0.625rem
    fontWeight: 400
rounded:
  sm: 3px
  md: 5px
  lg: 8px
spacing:
  "1": 2px
  "2": 4px
  "3": 6px
  "4": 8px
  "5": 12px
  "6": 16px
  "7": 20px
  "8": 24px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.background}"
    rounded: "{rounded.md}"
    padding: 8px
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: 16px
---

# Design

<!-- impeccable:design-map -->
Name: Lightweaver
Colors: primary oklch(74% 0.13 210), primary-alt oklch(80% 0.13 70), background oklch(16% 0.008 260), surface oklch(20% 0.010 260), surface-2 oklch(24% 0.012 260), surface-3 oklch(28% 0.014 260), border oklch(30% 0.012 260) (+8 more in the frontmatter)
Fonts: Geist (display, xl, lg, body, sm); Geist Mono (data, micro)
Spacing: 1 2px, 2 4px, 3 6px, 4 8px, 5 12px, 6 16px, 7 20px, 8 24px
Radius: sm 3px, md 5px, lg 8px
Don't:
- Don't go cyberpunk, neon, or theatrical — refined, not flashy.
- Don't add ornament, glassmorphism, or decorative color.
- Don't confuse this pro studio look with the warmer visitor captive-portal
Do:
- Do let the LED preview be the hero and keep chrome quiet around it.
- Do use one accent at a time, only to carry meaning (active, live, fault).
- Do keep the interface dense, legible, and out of the way.
- Do use Geist Mono for all numeric/technical data.
Map: .impeccable/surfaces/layout-inspector.md
Full: .impeccable/design-full.md (read a section when you need its detail)
