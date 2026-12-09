---
name: Video Subtitle Studio
description: AI-powered interactive video speech-to-text, translation, and subtitle editor
tokens_source: src/app/globals.css (@theme)
colors:
  primary: "oklch(0.51 0.18 255) (#0063c9 — Instrument Cobalt)"
  neutral-bg: "oklch(0.09 0.003 250) (#020203 — Pre-dawn Base)"
  neutral-surface: "oklch(0.115 0.006 250) (#040507 — Surface)"
  neutral-surface-2: "oklch(0.14 0.008 250) (#07090c — Elevated Surface)"
  neutral-border: "oklch(0.22 0.012 250) (#161b20 — Hairline Border)"
  accent-amber: "oklch(0.72 0.16 78) (#da9500 — Signal Amber)"
  text-primary: "oklch(0.95 0.008 250) (#ebeff4)"
  text-muted: "oklch(0.66 0.015 250) (#8c939b)"
typography:
  display:
    fontFamily: "var(--font-geist-sans), system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 700
    lineHeight: 1.2
  body:
    fontFamily: "var(--font-geist-sans), system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  subtitle:
    fontFamily: "var(--font-itim), cursive, sans-serif"
rounded:
  md: "0.5rem"
  lg: "0.75rem"
  2xl: "1rem"
spacing:
  sm: "0.5rem"
  md: "1rem"
  lg: "1.5rem"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "#ffffff"
    rounded: "{rounded.md}"
    padding: "10px 24px"
---

# Design System: Video Subtitle Studio

> **Single Source of Truth:** Color tokens ตัวจริงทั้งหมดอยู่ใน `src/app/globals.css` (`:root` และ `@theme inline`) ในระบบ OKLCH

## 1. Overview

**Creative North Star: "Pre-Dawn Flight Deck — The High-Contrast Subtitle Control Room"**

Video Subtitle Studio is a focused, high-precision media translation environment. It combines dark-mode utilitarian surface contrast with responsive audio waveform and subtitle synchronization. Designed for content creators and localizers, every UI element prioritizes legibility, speed, and real-time processing status.

The system explicitly rejects SaaS clichés such as washed-out gray text, decorative glassmorphism, canned gradients, or multi-step wizard modals that hide progress.

**Key Characteristics:**
- **Pre-Dawn Dark Canvas:** Near-neutral cool OKLCH base (`--bg`) with stepped solid surfaces (`--surface`, `--surface-2`).
- **High Legibility:** High-contrast ink (`--ink`) paired with Geist Sans for UI chrome and Itim reserved strictly for subtitle text (`.font-subtitle`).
- **Functional Instrument Accents:** Solid Instrument Cobalt (`--primary`) for primary actions and Signal Amber (`--accent`, hue 78) for secondary AI/status cues.

## 2. Colors

Color tokens are defined in `src/app/globals.css` (`@theme inline`) using OKLCH:

### Primary
- **Instrument Cobalt (`--primary`, `blue-600` / `oklch(0.51 0.18 255)`)**: Used for primary action buttons (`text-white` ≥ 5.81:1), timeline highlights, and active focus states. Hover uses `blue-500` (`oklch(0.55 0.17 255)`, ≥ 4.92:1).

### Secondary
- **Signal Amber (`--accent`, `hue 78`)**: Used for AI refinement/status accents and secondary interactive cues.
- **Legacy Class Note:** คลาส `purple-*` (`purple-300` ถึง `purple-700` และ `purple-950`) เป็นชื่อ legacy ที่ถูก remap เป็น **Amber (`hue 78`)** ใน `src/app/globals.css` ห้ามตีความว่าเป็นสีม่วง

### Neutral
- **Base Canvas (`--bg` / `zinc-950`)**: Maximum contrast backdrop for video previews and waveforms.
- **Stepped Surfaces (`--surface`, `--surface-2` / `zinc-900`)**: Solid opaque layers for headers, rails, cards, and modals.
- **Structural Border (`--border` / `zinc-800`)**: Crisp 1px borders dividing content regions.
- **Ink & Muted (`--ink`, `--muted`, `zinc-500`)**: All readable text tokens maintain ≥ 4.5:1 WCAG AA contrast on dark surfaces; `zinc-600` is reserved strictly for non-text (`bg-`/`border-`).

### Named Rules
- **The Single-Accent Action Rule:** Solid primary cobalt fill is reserved strictly for primary workflow actions (Translate, Select File). Secondary toolbar actions use neutral surfaces with subtle borders.
- **White-Text Hover Rule:** ปุ่มที่ใช้ `text-white` ห้าม hover ไปสีที่สว่างขึ้น (ยกเว้น `blue-500` ที่ darken จนผ่าน 4.92:1 แล้ว) — สีอื่นทั้งหมดต้อง hover ไปเฉดที่เข้มขึ้น (`emerald-800`, `cyan-800`, `indigo-700`, `purple-700`, `rose-800`)

## 3. Typography

- **Display & Body Font:** Geist Sans (`var(--font-geist-sans), system-ui, sans-serif`) for all UI chrome, headers, labels, and controls.
- **Subtitle Font (`.font-subtitle`):** Itim (`var(--font-itim), cursive, sans-serif`) ใช้เฉพาะข้อความซับไตเติล (editor input, video overlay, hardsub preview) เท่านั้น
- **Mono Font:** Geist Mono (`var(--font-geist-mono), ui-monospace, monospace`) for timestamps, durations, and counters.

### Hierarchy
- **Display** (Bold 700, 1.5rem, line-height 1.2): Main header title.
- **Headline** (SemiBold 600, 1.125rem, line-height 1.3): Section headers and modal titles.
- **Body** (Regular 400, 0.875rem, line-height 1.5): UI instructions and controls.
- **Label** (Medium 500, 0.75rem, letter-spacing 0.05em): Timecodes, status pills, and input labels.

## 4. Elevation & Surfaces

**No gradients, no glass.** Depth is conveyed strictly through stepped opaque surface tokens (`--bg` → `--surface` → `--surface-2`) and 1px hairline borders (`--border`), without decorative `backdrop-blur`, glassmorphism, or heavy `shadow-2xl` drop shadows.

### Named Rules
- **The Flat-Surface Rule:** Cards, headers, and side rails sit flat on opaque surface tokens. Overlays/modals use restrained `shadow-lg` with solid `bg-surface-2` and `border-border`.

## 5. Components

### Buttons
- **Shape:** `rounded-lg` (`0.5rem`), mobile touch floor `min-h-11 sm:min-h-0`.
- **Primary:** Solid `bg-blue-600 hover:bg-blue-500 text-white` (no gradients, no colored glow shadows).
- **Focus:** Global `:focus-visible` 2px cobalt outline (`--primary-bright`), respecting `prefers-reduced-motion`.

### Cards / Containers
- **Corner Style:** `rounded-xl` for nested cards/panels, `rounded-2xl` for top-level modals and workspace shells.
- **Background:** Solid opaque tokens (`bg-surface` / `bg-surface-2`), never semi-transparent glass or hardcoded hex/`rgba()`.
- **Border:** 1px hairline (`border-border`).

### Subtitle Editor Item
- **Style:** Bordered list item (`bg-surface-2/60 border-border`) with time range inputs and inline `.font-subtitle` editable text.
- **Focus / Active:** Highlighted active border when playback cursor reaches the subtitle timestamp.

## 6. Do's and Don'ts

### Do:
- **Do** use semantic OKLCH tokens from `src/app/globals.css` (`@theme`) and keep all readable text ≥ 4.5:1 WCAG AA.
- **Do** apply `.font-subtitle` (Itim) strictly to subtitle rendering and editing inputs.
- **Do** provide immediate, descriptive progress feedback during AI processing.

### Don't:
- **Don't** use `bg-gradient-to-*`, decorative `backdrop-blur`, `shadow-2xl`, or hardcoded hex/`rgba()` values in UI components.
- **Don't** use `text-zinc-600` or `placeholder-zinc-600` for readable text (reserve `zinc-600` for borders/fills only).
- **Don't** strip keyboard focus with bare `focus:outline-none` without a `focus-visible` ring.
