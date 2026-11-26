# Solumbe brand kit

![Solumbe brand board showing the split S, light and dark Canvas lockups, status treatments, and repository icons](brand-board.png)

**Solumbe** is the parent identity for the repository context foundation. **Solumbe IDE** uses the parent wordmark in its workspace header. The board shows the original Canvas lockup from the design exploration. The split S draws on the paths developers follow through a codebase. Iris is the brand accent. Ink and paper are the primary surfaces.

## Logo and app assets

| Asset | Light surface | Dark surface | Single color |
| --- | --- | --- | --- |
| Solumbe logo | [Light SVG](logo/wordmark-light.svg) | [Dark SVG](logo/wordmark-dark.svg) | [Ink SVG](logo/wordmark-mono-ink.svg) · [White SVG](logo/wordmark-mono-white.svg) |
| Solumbe symbol | [Light SVG](logo/mark-light.svg) | [Dark SVG](logo/mark-dark.svg) | [Ink SVG](logo/mark-mono-ink.svg) · [White SVG](logo/mark-mono-white.svg) |
| Solumbe Canvas lockup | [Light SVG](logo/canvas-lockup-light.svg) | [Dark SVG](logo/canvas-lockup-dark.svg) | [Ink SVG](logo/canvas-lockup-mono-ink.svg) · [White SVG](logo/canvas-lockup-mono-white.svg) |

- **Desktop tile** [SVG master](icons/app-icon.svg) · [1024 PNG](icons/app-icon-1024.png) · [512 PNG](icons/app-icon-512.png) · [256 PNG](icons/app-icon-256.png) · [128 PNG](icons/app-icon-128.png) · [32 PNG](icons/app-icon-32.png) · [macOS ICNS](icons/app-icon.icns) · [Windows ICO](icons/app-icon.ico).
- **Browser favicon** [SVG](icons/favicon.svg) · [ICO](icons/favicon.ico). The 16 px artwork is drawn on the pixel grid.
- Leave at least one stroke width of clear space around the visible artwork. Use the main logo at 24 px high or larger and the Canvas lockup at 28 px high or larger, sized by the full SVG frame. Use the tile for operating system launchers and the standalone mark where the name is already visible.
- Use the lowercase artwork in the logo. In prose, write **Solumbe** and **Solumbe Canvas**. The outlined logo assets require no font installation. For interface text use the platform system sans, with system monospace for code, paths, and CLI output.

## Interface icons

The line icons use a 24 × 24 grid with a 1.8 unit stroke and rounded joins. Use them at 20 or 24 CSS px. Inline the SVG to inherit `currentColor` from the surrounding interface.

[Repo map](icons/repository.svg) · [Context](icons/context.svg) · [Impact](icons/impact.svg) · [Changes](icons/changes.svg) · [Checks](icons/checks.svg) · [Review](icons/review.svg) · [Acceptance](icons/accept.svg) · [Terminal](icons/terminal.svg) · [Warning](icons/warning.svg) · [Blocked](icons/blocked.svg)

When a visible label accompanies an icon, use `aria-hidden="true"` on the inline SVG. Give icon-only controls an accessible name on the button and at least a 24 × 24 CSS px target. Use **Solumbe** as the accessible name of a logo that links home and give a duplicate decorative logo empty alt text. [W3C target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) · [W3C functional images](https://www.w3.org/WAI/tutorials/images/functional/)

## Color and accessibility

[CSS tokens](../../public/brand.css) define both themes. The table reports the lowest ratio across each documented set of sRGB foreground and background pairs. “Base” means page background and “surface” means the default panel.

| Pairing                                                    |   Light |    Dark | Minimum required |
| ---------------------------------------------------------- | ------: | ------: | ---------------: |
| Body text on reading surfaces                              | 14.63:1 | 11.29:1 |            4.5:1 |
| Muted text on base, surface, raised and selected           |  6.38:1 |  6.41:1 |            4.5:1 |
| Links and iris icons on base, surface, raised and selected |  7.39:1 |  6.48:1 |            4.5:1 |
| Primary button label, default and hover                    |  8.89:1 |  9.33:1 |            4.5:1 |
| Primary button fill against surrounding surfaces           |  7.39:1 |  7.39:1 |              3:1 |
| Primary hover fill against surrounding surfaces            |  9.94:1 |  9.29:1 |              3:1 |
| Control outlines against surrounding surfaces              |  3.80:1 |  3.46:1 |              3:1 |
| Focus ring against surrounding surfaces                    |  7.39:1 |  6.48:1 |              3:1 |
| Passed label and icon on its tint                          |  6.17:1 |  8.25:1 |            4.5:1 |
| Warning label and icon on its tint                         |  7.06:1 |  9.25:1 |            4.5:1 |
| Blocked label and icon on its tint                         |  6.16:1 |  6.83:1 |            4.5:1 |

- **Contrast** Use `--sl-control` where a boundary is needed to identify a control and `--sl-border` for decorative dividers. Use `--sl-focus` as a 2 px outline with a 2 px offset on the tested surfaces and keep the outline visible during keyboard navigation. [W3C text contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) · [W3C non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html) · [W3C focus visible](https://www.w3.org/WAI/WCAG22/Understanding/focus-visible.html)
- **Status and selection** Pair each state with a label and a distinct symbol. Underline links in body copy. Show selection with an additional marker and expose it programmatically using the selected or current state appropriate to the control. Use a symbol or prefix for added and removed lines. [W3C use of color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html)

The 68 checks cover the documented palette pairings. Each adopting surface needs its own accessibility verification for keyboard operation, semantics, zoom, and layout.

[Visual direction](direction.md)
