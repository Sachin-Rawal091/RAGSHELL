# Design System: Ragshell Desktop Builder
**Product:** Ragshell — Local-First Visual RAG Pipeline Studio
**Density & Mode:** Dark Mode (OLED Slate), High-Density Studio (`8/10`)

## 1. Visual Theme & Atmosphere
Ragshell uses a crisp, technical, low-glare dark workspace tailored for extended graph wiring, prompt iteration, and side-by-side RAG evaluation. Surfaces separate strictly by tonal depth and crisp hairline borders rather than heavy drop shadows. Interactive controls—especially inline-editable titles, toolbar buttons, and list items—must advertise affordance clearly through resting borders, subtle hover shifts, Lucide SVG icons, and unmistakable focus rings.

## 2. Color Palette & Roles
* **Abyssal Slate (`#0f172a`)** (`--rs-bg`): Primary canvas backdrop, recessed input wells, and nested card interiors inside modals.
* **Midnight Panel (`#1e293b`)** (`--rs-card`): Primary surface for top toolbar, side rails, node shells, and dialog containers.
* **Deep Harbor (`#131c2e`)** (`--rs-surface`): Elevated modal header bands, active list item hover states, and subtle segmented control wells.
* **Slate Steel Border (`#334155`)** (`--rs-border`): Hairline 1px borders framing panels, cards, inputs, and buttons.
* **Muted Steel Hover (`#475569`)** (`--rs-border-strong`): Interactive hover borders and subtle dashed dropzone/empty-state frames.
* **Crisp Alabaster (`#f8fafc`)** (`--rs-fg`): Primary text, active workflow names, headings, and node titles (`>= 14:1` contrast on `#0f172a`).
* **Cool Slate (`#94a3b8`)** (`--rs-fg-muted`): Secondary timestamps, metadata, helper descriptions, and inactive tab labels (`>= 4.5:1` contrast).
* **Electric Sky (`#38bdf8`)** (`--rs-accent`): Brand highlights, keyboard `:focus-visible` outlines, active tab underlines, and active selection borders.
* **Action Cobalt (`#2563eb`)** (`--rs-primary`): Primary affirmative buttons (`Open`, `Load Template`, active mode toggle).
* **Emerald Signal (`#16a34a` / `#34d399`)** (`--rs-success`): Run execution CTA, verified connection indicators, and active/saved confirmation state.
* **Amber Caution (`#f59e0b` / `#fbbf24`)** (`--rs-warning`): Unsaved (`isDirty`) dot indicator, trust-review pills, and provider setup prompts.
* **Crimson Alert (`#dc2626` / `#f87171`)** (`--rs-destructive`): Destructive confirmation buttons (`Confirm Delete`) and error banner text.

## 3. Typography Rules
* **UI Sans Stack:** System native UI sans (`-apple-system`, `BlinkMacSystemFont`, `"Segoe UI"`, `Roboto`, sans-serif) for fast desktop legibility.
* **Monospace Stack:** `ui-monospace`, `SFMono-Regular`, `Menlo`, `Consolas` with `tabular-nums` for latencies, chunk scores, ports, model IDs, and workflow slugs.
* **Hierarchy & Truncation:**
  * Primary workflow titles render at `14px`–`15px` `font-weight: 600` (`white-space: nowrap; overflow: hidden; text-overflow: ellipsis`) inside shrinkable `min-width: 0` containers so long titles never crush status badges or action buttons.
  * Body/descriptions stay `12px`–`13px` with `line-height: 1.5`; metadata/chips are never smaller than `11px` except compact `10px` uppercase pills.

## 4. Component Stylings
* **Buttons (`.rs-btn`):** Compact `6px` rounded corners, explicit `1px solid` borders on secondary actions, `150ms ease` hover/border/background transitions, `cursor: pointer` (`not-allowed` / `wait` when disabled/busy), and `2px solid #38bdf8` `:focus-visible` outline (`outline-offset: 2px`).
* **Inline Editable Title (`.rs-workflow-pill`):** Always renders with a recessed dark well (`#0f172a`), resting `1px solid #334155` border, visible edit pencil trigger (`Pencil` icon), ellipsis truncation when idle, Enter-to-commit/save, Escape-to-revert, and bright `#38bdf8` ring while editing so users immediately know it can be renamed.
* **Workflow Cards (`.rs-workflow-card`):** `8px` rounded cards (`#0f172a` inside `#1e293b` dialog), structured into a shrinkable left column (single-line truncated name + semantic non-wrapping badges + clean relative timestamp) and an anchored non-shrinking right action bar (`Open`, `Rename`, `Delete`). Raw internal IDs stay in subtle tooltips rather than cluttering rows.
* **Badges (`.rs-badge`):** Pill-shaped (`4px`–`999px`) low-glare translucent tints (`rgba(...)`) instead of oversaturated solid blocks, keeping contrast crisp (`>= 4.5:1`) without visual noise.

## 5. Layout Principles
* **Toolbar Budget (`56px` height):** Keep controls single-line cleanly aligned in three balanced groups (Identity & Mode left, History & Config + Primary Actions right) with `gap: 8px–12px`.
* **No Layout Jump:** Inline rename and delete confirmation controls fit cleanly inside row action slots without collapsing or wrapping titles awkwardly.
* **Reduced Motion:** Respect `@media (prefers-reduced-motion: reduce)` by disabling hover transforms and button transitions.
