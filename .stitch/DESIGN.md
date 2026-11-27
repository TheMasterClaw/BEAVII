# BAEVII Design System

Source: Google Stitch project **BAEVII UI Redesign** (`projects/7303076963398154680`).
Implemented as CSS variables in `src/app/globals.css` (`:root` = light, `.dark` = dark).

## Brand & style
Institutional-grade interface for onchain Index Token Funds (ITFs) on Base. Calm, analytical,
technical. No neon gradients, gloss or cartoon badges: obsidian surfaces, hairline borders and a
typographic hierarchy built for dense financial data.

## Colors (dark, native)
| Role | Hex | Token |
| --- | --- | --- |
| Canvas | `#0B0D12` | `--background` |
| Card surface | `#12151C` | `--card` |
| Subdued / row hover | `#1A1F2B` | `--secondary`, `--muted` |
| Hairline border | `#1F2430` | `--border` |
| Border hover | `#2D3547` | `--input` (approx.) |
| Primary / Base blue | `#2F6BFF` | `--primary` |
| Primary glow | `rgba(47,107,255,0.12–0.22)` | `--glow` |
| Positive delta | `#22C55E` | `--success` |
| Negative delta | `#EF4444` | `--destructive` |
| Text | `#F4F6FA` | `--foreground` |
| Muted text | `#8A93A6` | `--muted-foreground` |

Light mode mirrors the roles: canvas `#F7F8FA`, cards `#FFFFFF`, border `#E3E6EC`, ink `#0B0D12`.

## Typography
- **Headlines:** Space Grotesk, 500–600, tracking −0.01 to −0.03em (`font-display`, applied to h1–h3).
- **Body / UI:** Inter (`font-sans`).
- **Numbers, tickers, labels:** JetBrains Mono (`font-mono`), always `tabular-nums`.
- **Eyebrow / table head:** JetBrains Mono 11px, uppercase, 0.06–0.08em tracking (`.eyebrow`).

## Shape & depth
- Cards and panels: 12px radius, 1px hairline border, no shadow in dark mode.
- Buttons: 8–10px radius; primary has a soft inner highlight.
- Inputs: 8px radius, focus ring in primary.
- Ticker badges: mono 11px. Network pill: full radius with a 6px blue dot.
- Separation comes from surface steps and hairlines, not drop shadows.

## Components
- **Stat tile:** eyebrow label, mono metric (24–28px), muted sub-line.
- **Tables:** mono uppercase header in muted text, 1px row dividers, numbers right-aligned, row hover `--secondary`.
- **Sidebar:** lucide icons (no emoji), active item = accent fill + primary text, section headings as eyebrows.
- **Hero:** `.hero-glow` radial blue light + `.grid-texture` faint grid.
