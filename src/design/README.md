# Visual system

`tokens.ts` is the canonical source for typography, spacing, radii, control sizes, slider geometry, neutral colors, breakpoints and motion. `main.tsx` installs its CSS variables before the app renders. `system.css` defines shared visual roles using only those variables.

Use [`ResponsivePanel`](../components/ui/ResponsivePanel.tsx) for dialogs, popovers, option lists and context menus. Supply `open`, `onDismiss`, an accessible `label` and desktop positioning. On phones it renders a bottom tray with a draggable grip, scrollable content, safe-area padding and native modal focus. Set `busy` while dismissing would interrupt a save or export. Keep `SurfacePanel` for the shared palette, panel styles and non-modal notifications.

Use `PillButton`, `IconButton`, `TextField` and `SegmentedControl` for controls. The size scale is 48px for ordinary controls, 44px for icon actions, 56px for primary triggers and 32px for compact secondary actions. Avoid adding local radii, shadows, font sizes or heights.

Use `Toggle` for binary settings. The entire row switches state and the track and thumb exchange the panel's two colors.

`VerticalTactileSlider` is shared by material adjustments and desktop creation variation. It owns track/knob geometry, pointer capture, elasticity, wheel input, arrow keys, Home/End and reset on double-click. Supply a value, limits, label and theme. Mobile creation uses a horizontal range input inside the tray.

Use `ui-type-caption`, `ui-type-body`, `ui-type-choice`, `ui-type-title`, `ui-type-wordmark`, `ui-type-display`, `ui-type-prompt` and `ui-type-counter` for typography. Use the `--ui-space-*` scale for layout gaps and insets. Use the existing presets from `motionConfig.ts`, which derive their values from the same tokens.

Use `useMatchCut()` for page changes and changing labels. Spread `cut.page` or `cut.label` on the incoming motion element. Keep the full text visible through the cut. Avoid animated masks, clipped slides and fades when swapping content.

Geometry inside the artwork canvas, perspective transforms and exported pixel dimensions are document data, rather than interface spacing tokens.

## Wordmark

Use [Wordmark](../components/Wordmark.tsx) for the two-line logo. Keep the period after `Mockup.` and capitalize `Vision` on the second line. Use `Mockup Vision` for titles, accessible names and running text.

## Icons

Keep icons in their existing locations. Leave text-only actions, titles, selectors and menu items as text, including during loading and confirmation.

Use `<Icon name="pins" size="compact" />` from [Icons.tsx](../components/Icons.tsx) inside an `IconButton` with a descriptive `aria-label`. Studio tools use a 14 px glyph in a 32 px disc with a 44 px hit area. Use `ui-tool` for the same geometry on motion buttons. The export button uses an 18 px glyph and fills the entire 44 px disc. Use `aria-pressed` for tools and `aria-expanded` for menus. The glyph inherits `currentColor`. The same SVG works on light, dark, and scene-colored surfaces.

| Size | Box | Use |
| --- | --- | --- |
| `compact` | 14 px | Studio tools and artwork handles |
| `inline` | 16 px | Text actions and disclosure arrows |
| `regular` | 18 px | Default for 44 px discs, including export |
| `trigger` | 22 px | 56 px controls |
| `standalone` | 24 px | Exported SVG files |
| `display` | 32 px | Drop targets and confirmation |

Add geometry to [icons.tsx](icons.tsx) on the 24 × 24 grid. Center most contours between 3 and 21. Use round joins, round caps, and closed dots for small anchors. The stroke follows the optical size in `designTokens.glyph`. Reuse the same drawing for mirrored pairs. Inspect at 14, 18, and 22 px in both polarities.

Use a single `export` button for media, editable projects and layered PSDs. Use `download` to transfer a file. Use `variation` for the range of generated images and `adjustments` for material and lens settings. Use `erase` to clear the artwork and `close` to dismiss a notice or reference.

Run `npm run export:icons` to render standalone 24 px SVGs in `output/icons/`. Edit the source drawings and regenerate these files when needed.
