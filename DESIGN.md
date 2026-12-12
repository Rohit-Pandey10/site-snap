# Design System — SiteSnap

## Direction
Utilitarian, quiet light-mode developer tool (`achromatic-ledger` + `framed-sheet` hybrid) built for a compact `390px` Chrome Extension toolbar popup. High contrast, zero visual clutter, flat surfaces separated by `1px` hairlines.

## Product Identity
- **Name & Mark:** `SiteSnap` with a crisp 18×18 SVG viewfinder-zip mark in `#1d1f20` and `#0f766e`.
- **Signature Element:** Live crawl progress bar + route queue strip showing the exact current route and captured count (`tabular-nums`) as the dedicated background window steps through the site.
- **One Question Answered:** *"Is this site ready to capture, and how far along is the crawl?"*

## Design Tokens
- **Ground & Surfaces:**
  - `--ground: #f6f7f8`
  - `--surface: #ffffff`
  - `--raised: #f1f3f5`
  - `--border: #e5e7eb`
  - `--rule: #efefef`
  - `--control-border: #d1d5db`
- **Text:**
  - `--text: #111111`
  - `--muted: #525860` (passes 4.5:1 on white and `#f6f7f8`)
  - `--faint: #666c75`
- **Actions & Status:**
  - `--primary: #1d1f20` (primary action button fill, `#ffffff` ink)
  - `--accent: #0f766e` (active crawl progress bar & live indicator)
  - `--positive: #1f6f4a`, `--pill-positive-bg: #dcfce7`, `--pill-positive-ink: #064e3b`
  - `--negative: #b91c1c`, `--pill-negative-bg: #fee2e2`, `--pill-negative-ink: #7f1d1d`
  - `--warning-bg: #fffbeb`, `--warning-border: #fde68a`, `--warning-ink: #92400e`
- **Typography:**
  - `--font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
  - `--font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace`
  - `h1` title: `15px` / `600`; body: `13px`; labels/meta: `11px–12px`; tabular figures on all counts.
- **Radii & Spacing:**
  - `--radius-card: 8px`, `--radius-control: 6px`, `--radius-chip: 4px`
  - `4px` spacing scale (`8px` internal gap, `12px–16px` section gap, `14px` popup padding).
- **Rules:**
  - No gradients, no drop shadows on resting cards, no emojis, no decorative icons in tinted circles.
  - All interactive controls have visible borders/fills, `focus-visible` outlines, and `>= 32px` hit height.
