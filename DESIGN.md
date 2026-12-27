---
name: Meridian
description: Neurosurgical planning suite — precision instrument for white matter mapping, surgical planning, and connectivity analysis
colors:
  meridian-blue: "#2547D6"
  meridian-blue-deep: "#1A33A8"
  meridian-blue-soft: "#EEF1FB"
  meridian-blue-active: "#1F3CC0"
  paper-canvas: "#FAF8F3"
  parchment: "#F4F1EA"
  warm-vellum: "#EDE9DE"
  deep-navy-ink: "#0E1018"
  near-black-ink: "#15171C"
  ink-dim: "#5B5F66"
  muted-graphite: "#9095A0"
  hairline: "rgba(21,23,28,0.08)"
  surgical-red: "#B91C1C"
  signal-green: "#16744A"
  amber-warning: "#8F5E12"
  text-inverse: "#FAF8F3"
typography:
  display:
    fontFamily: "'Source Serif 4', 'Source Serif Pro', Georgia, serif"
    fontSize: "1.75rem"
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  title:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: "normal"
  body:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  label:
    fontFamily: "'JetBrains Mono', 'SF Mono', ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.35
    letterSpacing: "0.04em"
rounded:
  sharp: "4px"
  default: "4px"
  lg: "6px"
  xl: "8px"
  pill: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  2xl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.deep-navy-ink}"
    textColor: "{colors.text-inverse}"
    rounded: "{rounded.sharp}"
    padding: "8px 16px"
  button-primary-hover:
    backgroundColor: "#2A2D34"
    textColor: "{colors.text-inverse}"
    rounded: "{rounded.sharp}"
    padding: "8px 16px"
  button-secondary:
    backgroundColor: "#FFFFFF"
    textColor: "{colors.near-black-ink}"
    rounded: "{rounded.sharp}"
    padding: "8px 16px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-dim}"
    rounded: "{rounded.sharp}"
    padding: "8px 16px"
  button-danger:
    backgroundColor: "{colors.surgical-red}"
    textColor: "{colors.text-inverse}"
    rounded: "{rounded.sharp}"
    padding: "8px 16px"
  input:
    backgroundColor: "#FFFFFF"
    textColor: "{colors.near-black-ink}"
    rounded: "{rounded.sharp}"
    padding: "8px 12px"
  chip-active:
    backgroundColor: "{colors.meridian-blue-active}"
    textColor: "{colors.text-inverse}"
    rounded: "{rounded.pill}"
    padding: "4px 10px"
  chip-default:
    backgroundColor: "{colors.parchment}"
    textColor: "{colors.ink-dim}"
    rounded: "{rounded.pill}"
    padding: "4px 10px"
---

# Design System: Meridian

## 1. Overview

**Creative North Star: "The Surgical Atlas"**

Meridian is a precision instrument that maps the brain. Like a surgical atlas — a reference work built to be trusted, consulted under pressure, and annotated over time — its visual language is calibrated, purposeful, and cross-indexed. Every element is a reference layer. Nothing is decorative; everything is informational.

The aesthetic is Lattice editorial-light: a paper-warm canvas (not white, not gray — warm), cobalt as a navigation signal rather than a brand statement, hairline rules dividing space with minimal visual weight. The typography pairs Inter for all UI chrome with Source Serif 4 for editorial display moments (section titles, subject headers) and JetBrains Mono for data labels — tract names, metric values, file paths. The three fonts never compete; they mark three distinct information registers.

What this system explicitly rejects: the Epic EHR aesthetic (cramped forms, gray-on-gray, no information hierarchy); the dark SaaS analytics dashboard (glowing neon on black, dramatic but imprecise); the generic dev-tool dark theme (VS Code-adjacent, accent-on-everything, feels like a code editor not a clinical instrument); and consumer health app warmth (rounded cards, pastel gradients, motivational micro-copy designed for patients, not neurosurgeons).

**Key Characteristics:**
- Paper-warm light theme as default; full dark theme mirrors the ink-panel aesthetic
- Sharp 4px radii throughout — editorial, not playful
- Cobalt marks navigation and selection state; absent elsewhere
- Hairline borders (4–8% opacity warm ink) divide space without adding weight
- Three-font system: Inter (UI), Source Serif 4 (editorial), JetBrains Mono (data)
- Domain-specific tract palette (8 semantic colors) for visualization layers
- Warm ink shadows at near-invisible opacity (2–8%); elevation is felt, not seen
- `prefers-reduced-motion` respected throughout

## 2. Colors: The Warm Ink Palette

Restrained strategy: paper-warm neutrals dominate; cobalt appears as a navigation accent on ≤20% of any screen surface. The palette earns its restraint by contrast — when cobalt appears, it is always meaningful.

### Primary
- **Meridian Blue** (`#2547D6` / `--primary-500`): The signature cobalt accent. Used for active navigation state, selected items, primary action buttons in dark mode, focus rings, and data highlighting. Never applied decoratively.
- **Meridian Blue Deep** (`#1A33A8` / `--primary-700`): Hover state for primary-colored elements. Also used for active text links.
- **Meridian Blue Active** (`#1F3CC0` / `--primary-600`): Active chip and pill backgrounds. The slightly darker value creates a physically-pressed sensation.
- **Meridian Blue Soft** (`#EEF1FB` / `--primary-50`): Tint background for accent-soft surfaces — selected rows, highlighted states. Cobalt at whisper strength.

### Neutral
- **Paper Canvas** (`#FAF8F3` / `--bg-canvas`): The base layer. Warm off-white tinted toward the cobalt hue (chroma 0.005). Never pure white — the warmth is the point.
- **Parchment** (`#F4F1EA` / `--surface-2`): Hover surfaces, secondary panels, sidebar backgrounds. The second tonal layer.
- **Warm Vellum** (`#EDE9DE` / `--surface-3`): Tertiary surfaces, input backgrounds when distinguished from panels, divider-fill areas.
- **Near-Black Ink** (`#15171C` / `--text-main`): Primary text. Warm, deep navy-black. Never pure black.
- **Ink Dim** (`#5B5F66` / `--text-dim`): Secondary text, descriptions, meta labels.
- **Muted Graphite** (`#9095A0` / `--text-light`): Placeholder text, disabled labels, tertiary metadata.
- **Deep Navy Ink** (`#0E1018` / `--bg-ink`): The ink panel — sidebar dark mode accent, primary button background. The darkest neutral, used sparingly as a surface or as the primary button "dark pill."
- **Text Inverse** (`#FAF8F3` / `--text-inverse`): Text on deep-colored or ink-dark surfaces. Same warm tint as the canvas.
- **Hairline** (`rgba(21,23,28,0.08)` / `--border-main`): Default divider. At 8% opacity over Paper Canvas, it is audible rather than visible — a structural signal with minimal visual weight.

### Semantic
- **Surgical Red** (`#B91C1C` / `--danger`): Error states, destructive actions. High contrast against Paper Canvas.
- **Signal Green** (`#16744A` / `--success`): Completion, successful pipeline stages.
- **Amber Warning** (`#8F5E12` / `--warn`): Non-destructive warnings, missing inputs.

### Domain: Tract Palette
Eight semantic colors for white matter bundle visualization layers. These are fixed reference values — they encode anatomical meaning and must never be reassigned or reused for UI chrome.

| Token | Hex | Bundle |
|---|---|---|
| `--tract-cst` | `#E66A2C` | Corticospinal tract |
| `--tract-arc` | `#D4A516` | Arcuate fasciculus |
| `--tract-ilf` | `#0E8C5A` | Inferior longitudinal fasciculus |
| `--tract-unc` | `#0E6FB5` | Uncinate fasciculus |
| `--tract-cin` | `#5D3DBA` | Cingulum |
| `--tract-slf` | `#C53670` | Superior longitudinal fasciculus |
| `--tract-fnx` | `#7A6A4F` | Fornix |
| `--tract-cc`  | `#8B4513` | Corpus callosum |

**The Cobalt Navigation Rule.** Cobalt is a navigation and selection signal, not a brand paint. Its role is wayfinding. A screen heavy with cobalt has lost its editorial restraint — review whether the active states are correctly scoped.

**The Inverse Warmth Rule.** Text on `--bg-ink` surfaces uses `--text-on-ink`, which stays `#FAF8F3` in both themes. Text on other colored surfaces uses `--text-inverse` (`#FAF8F3` in light mode, `#0F1117` in dark). Never `#ffffff`.

**The Tract Semantic Rule.** The tract palette is anatomical data, not brand color. Never use tract colors for UI elements. Never use brand cobalt for tract visualization. The two systems are orthogonal.

## 3. Typography

**Display / Editorial Font:** Source Serif 4 (with Source Serif Pro, Georgia fallback)
**UI Font:** Inter (with system-ui, -apple-system, Segoe UI fallback)
**Data / Mono Font:** JetBrains Mono (with SF Mono, ui-monospace, Menlo fallback)

**Character:** The pairing is deliberate editorial contrast. Inter handles dense UI chrome — menus, labels, buttons, status text — with Inter's optical precision at small sizes (OpenType features cv02, cv03, cv04, cv11, ss01 enabled). Source Serif 4 surfaces in page titles and subject headers, giving the app an academic-publication weight that signals the domain. JetBrains Mono carries all numeric data, file paths, and tract names — its monospace rhythm makes scanning metric values and IDs fast and unambiguous.

### Hierarchy
- **Display** (Source Serif 4, 600, 1.75rem / 28px, -0.02em tracking, leading-tight 1.15): Page and section titles where editorial weight is appropriate. Subject names in the viewer header. Not used for headings inside dense panels.
- **Headline** (Inter, 600, 1.375rem / 22px, -0.02em tracking, leading-snug 1.3): Module group headers, major section labels, dialog titles.
- **Title** (Inter, 500, 1rem / 16px, normal tracking, leading-snug 1.3): Panel section headings, card titles, sidebar category labels.
- **Body** (Inter, 400, 0.875rem / 14px, normal tracking, leading-normal 1.5): All narrative text, descriptions, module explanations. Maximum 65–75ch line length where layout permits.
- **Label / Data** (JetBrains Mono, 400, 0.75rem / 12px, 0.04em tracking, leading-tight 1.35): Tract names, subject IDs, metric values, file paths, status codes, pipeline step identifiers. All data in the sidebar rail and result tables uses this face.
- **Caption** (Inter, 400, 0.6875rem / 11px, 0.04em tracking, uppercase): Timestamp metadata, section breadcrumbs, auxiliary counts.

**The Three-Register Rule.** Never use the serif or mono in the same element. Each register owns a distinct semantic domain: Inter = UI, Source Serif = editorial identity, JetBrains Mono = data. Crossing registers creates confusion — a field label in Source Serif looks broken; a metric in Inter loses scannability.

## 4. Elevation

The system uses restrained warm-ink shadows with opacity capped at 8%. Elevation is ambient and felt, not seen — like the gentle topography of a printed page rather than the dramatic lighting of a UI showcase.

Surfaces are distinguished first by background value (canvas < surface-2 < surface-3 < panel white), then by shadow. Shadows appear only as elevation increases: floating elements (tooltips, dropdowns, popovers) receive structural shadow; panels at rest receive ambient shadow only. Nothing is flat by accident; nothing is dramatic by choice.

### Shadow Vocabulary
- **Ambient** (`--shadow-xs`: `0 1px 2px 0 rgba(21,23,28,0.04)`): Background presence for elevated panels. Barely perceptible.
- **Resting** (`--shadow-sm`): Default panel separation. `0 1px 2px rgba(21,23,28,0.04), 0 1px 1px rgba(21,23,28,0.02)`.
- **Raised** (`--shadow`: `0 2px 4px -1px rgba(21,23,28,0.05), 0 4px 8px -2px rgba(21,23,28,0.04)`): Cards on hover, interactive panels with slight lift.
- **Panel** (`--shadow-panel`: `0 1px 2px rgba(21,23,28,0.03), 0 12px 32px -12px rgba(21,23,28,0.08)`): The sidebar and major panel containers. Long throw, very low opacity — creates floating separation from the canvas without looking like a drop shadow.
- **Floating** (`--shadow-md` / `--shadow-lg`): Dropdowns, popovers, select menus. The largest structural shadows at 6% max.
- **Modal** (`--shadow-xl` / `--shadow-2xl`): Dialogs and overlays. Still warm-ink, still restrained.
- **Focus Ring** (`--ring-primary`: `0 0 0 3px rgba(37,71,214,0.20)`): Cobalt at 20% — present, visible, not aggressive. Applied via `:focus-visible` globally.

**The Invisible Elevation Rule.** If you can clearly see a shadow in isolation from the component it's attached to, it is too heavy. Shadows in this system exist to separate surfaces, not to demonstrate depth. The correct test: blur your eyes. The shadow should be imperceptible; only the layered background values should produce the depth.

## 5. Components

### Buttons

Buttons are direct, low-ornamentation. Sharp 4px radius throughout. No rounded pills except for chips and badges. In light mode the primary button uses the Deep Navy Ink surface — a physically weighty "dark pill" that anchors primary actions without relying on cobalt.

- **Shape:** Sharp corners (4px radius). Height: 32px (sm), 36px (md), 44px (lg).
- **Primary (Dark Ink Pill):** Light mode: `--bg-ink` (`#0E1018`) background and border, `--text-on-ink` text; hover lifts 1px with `--slate-700` background. Dark mode: `--primary-500` background and border, `--text-inverse` text, `--primary-700` on hover.
- **Secondary:** White/`--surface-1` background, `--text-main` text, `1px solid var(--border-main)` border. Hover: `--bg-hover` background.
- **Ghost:** Transparent background, `--text-dim` text, no border. Hover: `--accent-soft` background. Used for lower-hierarchy confirmations and cancel actions.
- **Danger:** `--danger` background, `--text-inverse` text. Used for destructive confirmation only.
- **Disabled (all variants):** 40% opacity, `cursor: not-allowed`.

**The Dark Anchor Rule.** In light mode the primary button is ink-dark, so the primary action is the visually heaviest element on the screen. Weight signals consequence. Dark mode uses cobalt instead, so the label stays legible.

### Chips and Pills

Used for bundle selection, filter activation, algorithm choices.

- **Default:** `--parchment` background (`#F4F1EA`), `--ink-dim` text, `1px solid var(--border-main)` border, `9999px` radius.
- **Active:** `--primary-600` (`#1F3CC0`) background, `--text-inverse` text, matching border. State change is full background flip, not a stripe or underline.
- **Badge / Count:** `--bg-ink` or `--primary-text` background, `--text-inverse` text, `9999px` radius, 16px circle.

### Workflow Cards

The module selection cards in the pipeline builder.

- **Resting:** `1px solid var(--border-main)`, `--bg-panel` background, `4px` top/bottom + `6px` left/right radius.
- **Active (on):** `1px solid var(--primary-text)`, `--accent-soft` background. The full border activates — no stripe accent.
- **Locked:** 55% opacity, `cursor: not-allowed`. The lock icon tooltip explains the dependency.
- **Head element:** Now a `<button>` with `aria-pressed`. Reset: no browser button chrome; inherits grid layout.

### Inputs and Fields

- **Style:** `1px solid var(--border-main)`, `--bg-panel` background, 4px radius, 8px vertical / 12px horizontal padding. Inter body size (14px).
- **Focus:** Border shifts to `--primary-400` (`#5C73D6`). Box-shadow applies `--ring-primary` (`0 0 0 3px rgba(37,71,214,0.20)`).
- **Error:** Border shifts to `--danger`. Box-shadow applies `--ring-danger`.
- **Disabled:** `--surface-2` background, 60% opacity text, `cursor: not-allowed`.
- **Read-only:** `--surface-2` background, no focus ring.

### Combobox (Searchable Listbox)

The primary search pattern throughout the sidebar rail and workflow palette. Typing filters options; keyboard navigation (ArrowDown/Up, Enter, Escape) is fully wired.

- ARIA: `role="combobox"` on input, `aria-expanded`, `aria-autocomplete="list"`, `aria-controls` → listbox id, `aria-activedescendant` → active option id. Menu has `role="listbox"`; items have `role="option"` + `aria-selected`.
- Visual: magnifier icon left, no border on focus (border lives on the field wrapper), options in a Popover anchored below.
- Active option: `--accent-soft` background, no bold weight change.

### Toggle

- **Track:** `--surface-3` (off), `--primary-text` (on). 36px wide, 20px tall, `9999px` radius.
- **Thumb:** `--surface-1` white circle, `--shadow` elevation. Slides on `out-emphasized` easing (220ms) — no spring, no bounce.
- **Focus:** `outline: 2px solid var(--primary-500)` on the track label.

### Notifications

Post-fix pattern: background tint + full-border per severity. No `border-left` stripes.

- **Success:** `--success-soft` background, `1px solid var(--success)` border.
- **Error:** `--danger-soft` background, `1px solid var(--danger)` border.
- **Warning:** `--warn-soft` background, `1px solid var(--warn)` border.
- **Info:** `--accent-soft` background, `1px solid var(--info)` border.
- **Position:** Fixed, bottom-center, `max-width: 500px`. Animation: `transform-origin: bottom center`.

### Navigation Sidebar

- **Background:** `--bg-canvas` (`#FAF8F3`) in light mode; `--slate-50` in dark.
- **Active item:** `--accent-soft` background, `--primary-text` text, `--primary-text` icon color. Cobalt as the wayfinding signal.
- **Inactive item:** `--text-dim` color. Hover: `--bg-hover` background.
- **Width:** 232px expanded, 72px collapsed (icon-only mode).
- **Wordmark:** Source Serif 4 display weight — the only serif in the navigation system.

### Tract Viewer Sidebar Rail

A vertical category rail (Layers, Tracts, Structures, Networks, Plans) beside one resizable index panel (240-420px), both translucent `--bg-panel` with blur, floating over the canvas. The panel has a search field, Loaded/Files or Loaded/Available sub-tabs where they apply, and compact rows with a color dot. Tract semantic colors appear here as dot indicators rather than data layers. Behavior: `frontend/src/features/viewer/AGENTS.md`.

## 6. Do's and Don'ts

### Do:
- **Do** use cobalt (`--primary-500`) exclusively for active navigation state, selected items, focus rings, and dark-mode primary buttons. It is a wayfinding signal; its rarity makes it meaningful.
- **Do** use `--text-on-ink` for text on `--bg-ink` surfaces and `--text-inverse` for text on other colored surfaces. Never `#ffffff` or `white`.
- **Do** maintain 4px radius throughout interactive elements. The sharpness is intentional; it signals precision, not consumer softness.
- **Do** use JetBrains Mono for all numeric data, tract names, subject IDs, file paths, and metric values. Data has its own typeface.
- **Do** signal active state on cards and list items through full border color change + background tint. The full border is the active signal.
- **Do** use `prefers-reduced-motion` for all transitions and animations — the query is already implemented globally.
- **Do** apply focus rings via `:focus-visible`, not `:focus`. The global `*:focus-visible` base rule is in place; component-level rules with higher specificity override it.
- **Do** use `background-tint + full border` for severity-differentiated callouts (notifications, alerts). Background color change + border color change communicates state; no stripe needed.

### Don't:
- **Don't** use `border-left` or `border-right` greater than 1px as a colored accent on cards, list items, or alerts. This is prohibited. Signal state through full border color + background tint instead.
- **Don't** use `color: white` or `color: #ffffff` or `background-color: white`. Always use `var(--text-inverse)` or `var(--bg-panel)`. Every neutral is tinted.
- **Don't** use spring or elastic easing (`cubic-bezier(0.34, 1.56, 0.64, 1)` or high-stiffness/low-damping springs) for UI transitions. Use `--motion-easing-out` or `--motion-easing-out-emphasized`.
- **Don't** animate CSS layout properties (`width`, `height`, `top`, `left`) for visual effects. Use `transform: scale()`, `transform: translate()`, or `opacity` instead.
- **Don't** apply cobalt to data visualization elements. The tract palette is orthogonal to the brand palette. `--tract-unc` (`#0E6FB5`) is a tract color, not a UI accent.
- **Don't** add glassmorphism or `backdrop-filter: blur()` decoratively. Blur is reserved for modal overlays and viewer toolbar overlays only — surfaces that float above 3D rendering.
- **Don't** design for the Generic EHR aesthetic: no cramped table forms, no gray-on-gray hierarchy, no undifferentiated rows without visual landmarks.
- **Don't** design for Dark SaaS analytics: glowing neon accents on black backgrounds, gradient chart fills, "dramatic" dark themes that prioritize appearance over calibration.
- **Don't** design for Generic Dev-Tool Dark: VS Code-adjacent all-dark interface with accent-on-everything; Meridian is a clinical instrument, not a code editor.
- **Don't** add rounded corners beyond 8px (`--radius-xl`) on UI elements. `--radius-2xl` (12px) and above are reserved for shell/app-frame elements, not components. Rounded corners signal consumer apps; Meridian signals precision.
- **Don't** use hero-metric templates (large number + small label + gradient accent). Pipeline status and analysis metrics are secondary to the imaging data.
- **Don't** add gradient text (`background-clip: text` with gradient). Color carries no semantic value in Meridian's type system; emphasis is weight and size only.
