# History

How Loam's design got here. The record is the history section of
`endpoints/loam/docs/design.md`; this file carries the same entries.

## 2026-10-31. Design foundation before UI (D26)

Violet is the token engine. Loam's semantic layer is a Violet theme in light,
dark and high contrast. The design document, its skill, the component
checklist and a token-only lint come before the chrome grows past a
skeleton. Components are built as they are needed, under the checklist.

## 2026-10-31. One component set (D28, D38)

The FAST-AF components in `foundations/fast-af` are the shared set for Loam
and every other consumer. They take Violet themes as custom properties, with
defaults baked in from Loam's light theme, so a component renders with no
theme and no runtime present.

## 2026-11-01. Data, not a dependency (D50, revising D28)

A foundation may not require another family, so the components take Loam's
resolved themes from a committed export
(`tokens/violet-theme.export.json`), not through the Violet runtime. Their
literal fallbacks are checked against the light theme. Phase 0
specification, section 2.4.

## 2026-11-01. The theme (step 2, #635)

The tree, contract version 1 (127 ids: 108 component, 19 shell), three themes
with compact density, the exports and the contrast floors. Light and dark
start from `violet-elements`' values, with two raised to meet the floors:

- `color.text.muted` in light, `#6b7280` to `#616775`;
- `color.border.strong`, alpha 0.35 to 0.48 in light and 0.26 to 0.37 in
  dark.

Compact keeps every target at 24px or more. High contrast is new: neutral
surfaces, 7:1 text, 3:1 non-text, a 3px focus width and spread shadows.

## 2026-11-01. The design document (step 4)

`design.md` and this skill, written from the theme as built. Decided:

### The resting field border must meet 3:1

Step 2 left `color.field.border` an alias of `color.border.subtle`: 1.22:1
on both field backgrounds in light, 1.40:1 and 1.45:1 in dark. WCAG 1.4.11
holds the visual information needed to identify a component to 3:1 against
adjacent colors; a faint border may stay only when something else
identifies the field. Nothing else does: `color.field.background` is
`color.surface.page`, between 1.04:1 and 1.38:1 against the other surfaces,
and `shadow.control` is a soft drop shadow (at most 0.09 alpha in light), not
an edge.

The change, for the theme and the components together (landed in #645;
see below):

| Id | Light (`loam`) | Dark (`loam/dark`) | High contrast (`loam/high-contrast`) |
|----|----------------|--------------------|--------------------------------------|
| `color.field.border` | alias of `color.border.strong`, `rgba(28, 26, 13, 0.48)`: 3.15:1 on the field background, 3.06:1 on the read-only one | the same alias, `rgba(255, 248, 235, 0.37)`: 3.34:1, 3.19:1 | override to `color.border.subtle`, `#595959`: 7.00:1, 6.26:1, as today |
| `color.field.border.hover` | `rgba(28, 26, 13, 0.64)`: 5.22:1, 4.96:1 | `rgba(255, 248, 235, 0.52)`: 5.36:1, 4.85:1 | override to `color.border.strong`, `#000000`, as today |
| `color.field.border.invalid` | alias of `color.state.danger.text`, `#B42318`: 6.51:1, 5.70:1 (today 1.73:1, 1.68:1; dark 1.68:1, 1.69:1) | the same alias, `#F5C7C2`: 11.86:1, 9.59:1 | the same alias, `#A30000`, as today |

- `shell.color.handle.hover` keeps aliasing `color.border.strong`.
- `pairs.ts` holds `color.field.border` and `color.field.border.invalid` on
  both field backgrounds to 3:1 in every theme.
- The field components must read the field tokens. Today the eight that
  read `color.field.border.hover` (`text-field`, `text-area`, `select`,
  `combobox`, `date-picker`, `date-range-picker`, `time-picker`,
  `color-picker`) draw their resting border from `color.border.subtle`
  through `--_border-subtle`, so a theme change alone renders nothing new.
  Each must draw it from `color.field.border`, with its literal fallback at
  the new light value, recorded in FAST-AF's provenance.

Ratios were measured with `theme`'s `contrastRatio` against the built theme,
translucent colors drawn over the field background over
`color.surface.page`.

### The parts

Bars (title bar, rail, tab bar, status bar) on `color.surface.subtle`; the
sidebar, inspector and panel on `color.surface.card`; main on
`color.surface.page`; floating layers on `color.surface.floating` with
`shadow.floating`. Parts abut, flat, with a `1px` `color.border.subtle` line
between inline parts. Insets from `space.layout.sm` and `space.layout.md`.

### Handles, motion, backdrop, family

- The handle's 4px bar takes the place of the boundary line and has a 24px
  (`size.target.compact`) hit area.
- Grid tracks change at once, including the panel maximizing. Overlays fade
  and never take a `transform`, as `violet-dialog` does, because a transform
  makes an overlay the containing block of its fixed-position popups. Under
  reduced motion nothing moves, and loading shows as text or a determinate
  `violet-progress`.
- Text on a hovered or pressed item is `color.text.secondary` or stronger:
  `color.text.muted` measures 4.45:1 or less on
  `color.action.secondary.hover` and 4.01:1 or less on `.pressed` in light
  (4.40:1 and 3.84:1 in dark). Step 7 adds the pairs it uses to `pairs.ts`.
- **The resting handle stays below 3:1** in light and dark
  (`shell.color.handle.rest`, about 1.2:1 and 1.4:1). Unlike a field, which
  must be found before it can be used, a handle sits where every part
  boundary is; the pointer finds it by the resize cursor and
  `shell.color.handle.hover` (3:1, held), the keyboard by F6 and the focus
  indicator with `shell.color.handle.active` (3:1, held). A judgement
  against WCAG 1.4.11: if an audit reads the boundary as the only visual
  information identifying the handle, the rest color becomes
  `color.border.strong`.
- The modal backdrop is `color.surface.page` at opacity 0.6.
- The font family stays the shared components' stack until the contract has
  an id for it.

### Open

- A font-family id, and a focus-width id components outside the chrome can
  read, for contract version 2.

## 2026-11-01. The resting field border (#645)

The values above landed, for the theme and the components together:

- `color.field.border` aliases `color.border.strong` on `loam`;
  `color.field.border.hover` is `rgba(28, 26, 13, 0.64)` on `loam` and
  `rgba(255, 248, 235, 0.52)` on `loam/dark`; `color.field.border.invalid`
  aliases `color.state.danger.text`. `loam/high-contrast` keeps its values by
  overriding the resting border with `color.border.subtle` and the hover
  border with `color.border.strong`.
- `pairs.ts` holds the resting, hover and invalid borders on both field
  backgrounds to 3:1 in every theme.
- The eight field components draw the resting border from
  `color.field.border` and the hover border from `color.field.border.hover`,
  through `--_field-border` and `--_field-border-hover` in
  `violetFieldTokenDefaults`, whose invalid fallback moved to the new light
  value; the color picker's hex input reads `color.field.border` too, and
  components that take `--_danger-border` from the field defaults follow the
  new invalid border (the file upload's invalid drop zone among them). The
  focus border is unchanged. Recorded in FAST-AF's provenance (D50).

## 2026-11-01. The chrome (step 7)

- Handles are children of their parts, on the part's `1px` boundary with
  main, so each separator is inside its part's landmark.
- WCAG 2.5.7: a click on a handle without dragging steps through the
  minimum, default and maximum sizes.
- Quiet buttons: transparent at rest, `color.action.secondary.hover` and
  `.pressed` with `color.text.primary`, and the selected-control fill and
  foreground alone when pressed. `pairs.ts` holds text on the hover and
  pressed colors, and danger text on the floating surface.
- `violet-option` reads `--color-surface-highlight`, not a contract id; the
  palette maps it to `color.surface.card` until the component is fixed.
- A maximized panel collapses main to zero and makes it `inert`.
- The shell renders its parts after the first `appearance-get`, so nothing
  paints in the wrong theme.
- **2026-11-02. Native apps (phase 1 step 4).** `loam-mount`, `loam-list`,
  `loam-part-header`, `loam-app-entry`, `loam-status-action`, `loam-toast-region`,
  `loam-toast` and `loam-modal` join the chrome behind a dynamic import, with no
  new token.
- **2026-11-02. Sandboxed views (phase 1 step 5).** `loam-view-frame` joins the chrome in a chunk
  of its own, with no new token. A view reads the contract's component ids through `dev.loam/tokens`.
- **2026-11-02. The console (phase 1 step 6).** `loam-console`, from `@lushly-dev/loam-console`, joins the
  list. The adapters' classes map to tokens: `afd-status-success`, `-failure` and `-warning` to
  `color.state.*.text`; `-info` to `color.text.secondary`, since the contract has no `color.state.info`,
  and `-muted` to `color.text.muted`; `afd-bold` to `weight.semibold`. A field's error is its supporting
  text, prefixed "Error:", in `color.state.danger.text`. `violet-select`'s list opens under its trigger
  with `position: absolute`, because its `position: fixed` lands in the wrong place inside the mount's
  `contain: content`.
- **2026-11-03. The rail and the parts (phase 2 step 6).** The rail and the tab bar gain two bands
  and a divider, `loam-section-entry`, `loam-project-switcher` and its list (`loam-project-list`, in
  a `violet-popover`, or a modal `dialog` in the compact class), and one shared `loam-tooltip` per
  shadow root in the top layer, placed by anchor positioning set through CSSOM; the settings entry's
  own tooltip CSS goes. A dimmed entry uses the disabled state and stays focusable. `loam-list` gains
  a `region` heading for a dual-scope app's two groups, `loam-part-header` breadcrumbs, and the status
  bar the workspace and project items. No new token; three raw lengths became `shell.size.*` ids.
- **2026-11-07. The editor area (phase 2 step 10).** `loam-editor-area`, `loam-editor-group` and
  `loam-editor-frame` join the chrome in the `editor` chunk, with fixtures in `editor.specimens.ts` and no
  new token. The tab strip is hand-written; a tab's close and menu buttons are `aria-hidden` and out of
  the Tab order, since axe refuses a named button inside a `tablist`, so Delete and Shift+F10 on the tab
  reach them. The selected tab has a block-end bar, a preview italics and `(preview)`, an unsaved tab `●`
  and `, unsaved`. The area's region is named "Documents", and an editor's mount is no landmark.
- **2026-11-09. The second type (phase 2 step 13).** `checklist`'s editor, an app's sandboxed view page,
  with no new token. A view's focus ring is `size.space.xs` of `color.focus.ring` (`Highlight` under forced
  colors), since `shell.size.focus` is the shell's; it sets `color-scheme` from the host context's `theme`;
  an item is a `button` with `role="checkbox"`, its box on the field tokens, done a tick and a line through.
- **2026-11-12. Brief before writing markup (Component Briefs, step C5).** Call `components-brief` from the
  repository's `umbel` MCP server before writing Loam markup with `violet-*` components; `design.md` wins
  where the brief and Loam's rules differ.
- **2026-11-17. AFD's theme, Refined (D159, #1430).** The theme's values were the palette the
  components were first drawn in, Lushly's (oat, tomato, sage, Montserrat). They become AFD's own, Refined,
  from the AFD site's design system, approved by the owner on the site's review pages: ink on paper, mint for
  what is chosen, blue focus, fields toward the base with an inner cut, a soft mint on a selected checkbox,
  switch or radio, greyed tints behind messages, rounding on buttons and fields (4, 8, 12px), and Inter,
  Space Grotesk for headings and IBM Plex Mono, which Loam ships. D28 and D50 stand: one component set, many
  design systems, and the built-in default is AFD's, shared with Loam. Lushly carries its look as its own
  theme set (lushly#2468); the old values are at `599be245`. Dark `color.border.strong` is an added
  stone-450, lighter than Refined drew, to keep 3:1 with margin on the subtle surface. A read-only field draws its line in
  `color.border.strong` and its placeholder in `color.text.secondary`, measured over every surface a field
  sits on. High contrast's pressed surface and state icons, and dark's success icon, which had kept Lushly's
  values, take their own.
- **2026-11-23. Cerulean 235° for selection, focus and accent (D172).** Selection (`color.surface.selected`,
  `color.control.selected.*`), `color.focus.ring`, `color.accent.*` and light's primary hover/pressed move off
  mint/green (selection, dark focus, light primary hover/pressed) and blue (light focus, accent) onto a
  unified OKLCH 235° cerulean ramp (`ref.color.cerulean.*`), anchored to `#28769e` (light focus) and `#3d92bf`
  (dark focus, saturation-balanced to light). Primary buttons keep ink/paper, `color.state.success.*` keeps
  mint/green, and high contrast is unchanged.
- **2026-11-24. The `violet-` prefix (#1786).** Contract version 2: every property moves to `--violet-<id>`
  with the same ids, shared with Violet's runtime and exporter.
- **2026-11-24. Scales two-stage ramps and purpose-named tokens (#1111, #2197).** Contract version 3 (123
  ids: 104 component, 19 shell), component export version 2, and `violet-elements` interface version 5 (96
  ids). Added Stage 1 `ref.*` ramps and ten Violet constraints (`ramp` + `no-positional-names`) enforced by
  `theme:check`; retired 16 positional ladder ids, added `space.inline.hairline`, and renamed 25 semantic ids
  to purpose names across Loam and `violet-elements`.
