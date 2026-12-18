# ZakiStudio Design System (`DESIGN.md`)

> Established with the `impeccable` Operate-mode methodology. Every UI change in ZakiStudio must respect these principles so the workspace stays calm, fast, and minimal as features grow.

## 1. Surface Mode & Core Philosophy

- **Mode:** `Operate` — ZakiStudio is a desktop screen-recording and video-editing studio. The recorded video is the hero; all chrome must recede.
- **Visual World:** Neutral Obsidian Graphite (dark hero theme) with subtle hairline borders and quiet indigo accents, paired with a clean Porcelain Slate light theme.
- **Progressive Disclosure:** High-frequency editing tools stay one click away; low-frequency preferences, project lifecycle actions, and secondary effect triggers live inside compact popovers or menus.

## 2. Color & Surface Hierarchy (Dark Hero)

- **Canvas / Stage (`--bg`):** `#000000` (editor stage) / `#09090b` (app base)
- **Primary Docked Chrome (`--surface`):** `#0e0f12` (inspector, facet rail, HUD)
- **Raised Controls & Menus (`--surface-1`):** `#14151a`
- **Hover & Secondary Plates (`--surface-2` / `--surface-3`):** `#1b1d24` / `#242731`
- **Hairline Borders:** Translucent white hairlines (`rgba(255, 255, 255, 0.08)` default, `rgba(255, 255, 255, 0.05)` soft, `rgba(255, 255, 255, 0.14)` elevated) so panels fuse smoothly without harsh opaque seams.
- **Accent Restraint (`--accent: #7366ff`):** Reserved strictly for the primary CTA (`Export`), active selection states, and keyboard focus rings. Never use colored outer glows as decoration on idle controls.
- **Semantic Colors:** Crimson (`--danger`) is reserved for recording, destructive actions, and trim/cut regions; sky blue (`--playhead`) marks the timeline playhead.

## 3. Typography & Rhythm

- **Font Stack:** `Geist` for UI labels and headings; `Geist Mono` with `font-variant-numeric: tabular-nums` for timecodes, durations, and numeric readouts.
- **Density & Chrome Heights:**
  - Top bar: `48px`
  - Floating canvas toolbar pill: `36px`
  - Timeline toolbar: `34px`
  - Docked facet rail: `46px` (icon-only with tooltips)
- **Radius Scale:** `6px` (`--r-sm`, compact tools), `8px` (`--r-md`, buttons & inputs), `12px` (`--r-lg`, popovers & cards), `9999px` (`--r-pill`, floating capsules).

## 4. Non-Negotiable Craft Floor

1. **No one-sided accent bars on rounded boxes** (e.g., no 3px vertical stripe pseudo-elements on rounded buttons or cards). Use a full border or subtle tinted surface instead.
2. **No stacked duplicate headers:** When a navigation rail already highlights the active section, do not repeat the section title in a second header above sub-tabs.
3. **No nested cards inside cards:** Use spacing and hairline dividers rather than boxes inside boxes.
4. **No duplicate progress bars:** The timeline ruler and playhead own scrubbing; transport controls remain compact (`Play/Pause`, clip jump, timecode).
5. **Accessible states everywhere:** Every interactive control must provide distinct default, hover, active, disabled, and keyboard `focus-visible` states with descriptive `aria-label` / `title`.
