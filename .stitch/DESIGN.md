# BEAVII Design System: "The Beaver Ledger"

Source: Google Stitch project **BAEVII — The Beaver Ledger** (`projects/16129293267360208508`).
Implemented as CSS variables in `src/app/globals.css` (`:root` = paper edition, `.dark` = night edition).
Supersedes the earlier dark/Base-blue system (Stitch project `7303076963398154680`).

## Idea
A financial broadsheet published by the beaver mascot. Editorial, warm and confident. Every number
on the landing page is live from the chain; nothing is a mock-up.

## Rules
- **One accent.** Tail rust is for italics, links, active states and section numbers. Everything else is ink.
- **Ink buttons.** Primary actions are solid ink on paper (cream on ink at night). No blue, no glow.
- **Rules, not boxes.** Prefer hairline rules (`border-foreground/15`) and a full ink rule under section heads
  over cards. Cards stay for dashboard panels only.
- **Serif is for display only.** Instrument Serif has one weight: use it big (h1/h2, fund names, numerals),
  never with `font-semibold`. Card titles and h3 use Geist semibold.
- **Numbers in mono**, always `tabular-nums`.
- **Funds get cover art** (`FundCover`): one illustration per ITF, picked from its address.

## Colors
| Role | Paper | Night | Token |
| --- | --- | --- | --- |
| Page | `#F4EFE6` | `#14110E` | `--background` / `--paper` |
| Panel | `#FBF8F2` | `#1C1814` | `--card` |
| Ink (text, primary buttons) | `#1A1714` | `#F2EBDD` | `--foreground` / `--primary` |
| Muted ink | `#6B6358` | `#A39A8B` | `--muted-foreground` |
| Hairline | `#DDD5C7` | `#2E2822` | `--border` |
| Tail rust (the one accent) | `#C2410C` | `#F0743E` | `--brand` |
| Gain | `#2F7D4F` | `#5DBB7E` | `--success` |
| Loss | `#B42318` | `#F04438` | `--destructive` |

Charts keep the validated categorical palette (`--viz-1..6`).

## Typography
- **Display:** Instrument Serif 400 (+ italic), tracking −0.01em, set very large (`clamp(3.5rem, 9vw, 8.5rem)` on the hero).
- **UI / body:** Geist.
- **Data and labels:** JetBrains Mono; labels 10.5–11px uppercase, 0.08–0.12em tracking (`.eyebrow`).

## Shape and texture
- Radius 6px (`--radius: 0.375rem`); cover art 2px; badges pill.
- No drop shadows. `.paper-grain` adds a faint print texture on the landing page.
- Logo: `public/baevii-mark.png` (ink on transparent). `.logo-ink` prints it cream in the night edition.

## Signature components
- **Masthead line:** `Vol. I · Base Sepolia edition · date · Testnet` in mono.
- **Ticker tape:** live prices of the flagship fund's stocks, scrolling, pauses on hover, off for reduced motion.
- **Section heads:** `§01` in rust mono + serif title + full ink rule.
- **Numbered ruled list** instead of icon-card grids.
