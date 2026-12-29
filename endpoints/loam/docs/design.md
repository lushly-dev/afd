# Loam design

| Field | Value |
| --- | --- |
| Status | Living document; the design record for Loam's chrome and kit. Written 2026-11-01 as step 4 of the [phase 0 specification](phases/0-kernel-chrome/spec.md) (section 2.5, D26) |
| Owner | Repository owner; any agent changing Loam's chrome, kit or theme proposes amendments by pull request |
| Source of values | `@lushly-dev/loam-theme`: the DTCG tree in [`packages/theme/tree/`](../packages/theme/tree/), the contract in [`packages/theme/contract/tokens.json`](../packages/theme/contract/tokens.json), the contrast pairs in [`packages/theme/src/pairs.ts`](../packages/theme/src/pairs.ts) |
| Skill | [`loam-design`](../../../.claude/skills/loam-design/SKILL.md) carries the same rules for agents; where the two differ, this document is right and the skill is corrected |
| Read first | [STATUS.md](STATUS.md), then the [phase 0 specification](phases/0-kernel-chrome/spec.md), sections 2 and 5 to 7 |

Every rule here names the tokens it uses, by contract id (`color.surface.page`).
The custom property is `--violet-` and the id with `.` replaced by `-`
(`--violet-color-surface-page`; see [the `violet-` prefix](#the-violet-prefix)). Values are the light theme in comfortable density
unless a rule says otherwise; the [token reference](#the-token-layer-and-the-contract)
gives every theme.

## Principles

1. **The shell recedes.** Loam is the soil, not the plant. The chrome sits on
   quiet surfaces and leaves contrast, color and motion to the apps' content.
   Nothing in the chrome is loud by default.
2. **Tokens only.** A Loam component writes no raw color and no raw length
   but `0` and `1px`; it reads semantic tokens from the contract.
   `lint:tokens` enforces it (spec 2.7).
3. **Every theme is a first-class theme.** Light, dark and high contrast are
   designed and checked together, in both densities and under forced colors.
   No theme is a filter over another.
4. **Contrast is measured, not judged.** Each color pair a component relies
   on is listed in `pairs.ts` with its floor, and `theme`'s `test` fails
   when a value misses it.
5. **State never rests on color alone.** Selected, invalid and disabled
   states change shape, text or an attribute as well as color.
6. **Motion confirms, never decorates.** Movement shows where something came
   from or went. Under `prefers-reduced-motion` only opacity and color change.
7. **One source.** The kernel's layout state and the theme's shell tokens
   agree (`theme:check`); CSS and tests read the layout class from one
   attribute, `data-layout-class`.

## The token layer and the contract

Three layers, read in one direction:

| Layer | Ids | Who reads it |
| --- | --- | --- |
| Primitives | `ref.color.<family>.<step>`, `ref.space.<px>`, `ref.type.<step>.{size,line}`, `ref.radius.<px>`, `ref.target.<px>` | Only the tree's semantic tokens. No export contains them, and the lint fails any component that reads or sets a `--violet-ref-*` or `--ref-*` property |
| Component ids | 104 ids under `color.*`, `size.*`, `space.*`, `radius.*`, `shadow.*`, `duration.*`, `easing.*`, `type.*`, `weight.*`, `z-index.*` | The shared `violet-elements` components and every Loam component |
| Shell ids | 22 ids under `shell.size.*` and `shell.color.*` | `@lushly-dev/loam-chrome` only; the lint fails a shell id read or set anywhere else |

- **The contract** is version 3: 126 ids, each with its custom property, type
  and kind (`component` or `shell`), in `contract/tokens.json`. Version 1 was
  `violet-elements`' registry with no rename; version 2 kept its ids and moved
  every property under the `violet-` prefix; version 3 (Scales, #1111) added
  four Stage 1 `ref.*` ramps, retired the 16 makeshift ladder tokens, added
  `space.inline.hairline`, and renamed the 25 positional semantic tokens to
  purpose-named ids.
- **Themes and density** are attributes on `document.documentElement`, set by
  the chrome from `appearance-get`'s `resolved` and `density`:
  `data-loam-theme` is `light`, `dark` or `high-contrast`, and
  `data-loam-density` is `compact` or absent (comfortable). The chrome applies
  `loam-theme.css` through `adoptedStyleSheets`; no `<style>` element and no
  style attribute is used.
- **Private aliases** (`--_name`) are allowed when declared in the same
  stylesheet from a contract id, from another sound alias, or from a state
  property. The shell sets `--_sidebar-width`, `--_inspector-width`, `--_agents-width` and
  `--_panel-height` through CSSOM from layout state. The title bar reports `--_actions-width` to the shell.
  The editor narrows this value on main to just the overlap with the actions. The measurement is local to the view.
- **Changing a value** is an edit to the DTCG tree (`tree/*.tokens.json`), then
  `theme:check` and `theme`'s `test`. A value never changes in component CSS.
- **Adding, removing or retyping an id** changes the contract: regenerate it
  with `theme:check --write`, review the diff, and record it here. A new
  component id also needs its literal fallback in `violet-elements` (D38).
  Add a semantic id for a new role rather than reusing one whose role differs.

### The `violet-` prefix

Since 2026-11-24 ([#1786](https://github.com/lushly-dev/afd/issues/1786),
contract version 2, `violet-elements`' token interface version 4), every
token's custom property is `--violet-` and the id with `.` replaced by `-`:
violet-runtime's `tokenCustomProperty(id, 'violet')`, the one naming rule
the runtime, Violet's CSS exporter (`prefix: 'violet'`), `violet-elements`
and this theme share. Violet's own output now drives the components and the
chrome with no remapping.

- **`shell.*` stays Loam's.** Its ids are not in the components' interface,
  only the chrome reads them, and the lint still fails them anywhere else.
  They take the same rule (`shell.size.rail` is `--violet-shell-size-rail`):
  the prefix names Violet's naming, not who owns the id.
- **Loam keeps its own sheet.** `loam-theme.css` still carries every theme,
  the shell and compact density on `data-loam-theme` and
  `data-loam-density`, with the new names; `violet-elements`' generated sheet
  is not installed by the chrome.
- **Migrating.** Read `var(--violet-<id>)` where Loam read `var(--<id>)`:
  `var(--color-surface-page)` <!-- violet-prefix: keep -->
  becomes `var(--violet-color-surface-page)`, `var(--shell-size-focus)` <!-- violet-prefix: keep -->
  becomes `var(--violet-shell-size-focus)`. The components' own knobs
  (`--violet-icon-size`, `--violet-target-size`, `--violet-font-family`) keep
  their names. `node scripts/codemods/violet-prefix.mjs` moved Loam, the
  components, the site's FAST-AF pages, the health dashboard and the
  examples; `--check` reports any old name left in its plan's paths.
  `loam-lint-tokens` fails an unprefixed read as `unknown-property`, since
  the contract no longer lists it.
- **For one preview release,** `violet-elements`' generated sheet also
  declares each old name as a `var()` of the new one, so a hand-written read
  outside Loam keeps working; Loam's sheet has no such aliases, and the
  block is removed in the release after.

## The type ramp

Five roles backed by the `ref.type.{100,200,250,300,400,500}.{size,line}` Stage 1 ramp. Each role is a size, a line height and a weight read together, with
the ids `<role>.size`, `<role>.line` and `<role>.weight` (for example
`type.body.size`); never mix the parts of two roles.

| Role | Size | Line | Weight | Use |
| --- | --- | --- | --- | --- |
| `type.caption` | 12px (`ref.type.200.size`) | 16px (`ref.type.200.line`) | 400 (`weight.regular`) | Status bar items, counts, keyboard hints in the palette |
| `type.label` | 13px (`ref.type.250.size`) | 16px (`ref.type.250.line`) | 500 (`weight.medium`) | Bar labels, tab bar labels, part headers' secondary text, field labels |
| `type.body` | 14px (`ref.type.300.size`) | 20px (`ref.type.300.line`) | 400 (`weight.regular`) | Running text, list rows, palette results, empty-state sentences |
| `type.heading.section` | 18px (`ref.type.400.size`) | 24px (`ref.type.400.line`) | 600 (`weight.semibold`) | A part's header, the palette's search text |
| `type.heading.page` | 24px (`ref.type.500.size`) | 32px (`ref.type.500.line`) | 600 (`weight.semibold`) | The one heading of main's empty landing ("No apps yet") |

- Use the `type.*` ids; Stage 1 `ref.type.*` steps are private to the tree and
  never exported, so a ramp change reaches every use.
- `weight.light` (100) is in the contract because it was in the
  components' registry; no component reads it, and the chrome does not use
  it.
- Density does not change type.
- **Family.** `font.family.body` is the interface's typeface,
  `"Inter", system-ui, sans-serif`; `font.family.heading`, Space Grotesk, is
  the title steps' (the dialog's title, the text component's title variants);
  `font.family.mono`, IBM Plex Mono, is for code, a command's name and the
  console's output. Every Loam element reads the ids, never a literal stack.
  Loam ships the faces (D159): `@lushly-dev/loam-theme`'s `fonts/`, latin
  woff2 under the SIL Open Font License 1.1, Inter 400, 500 and 600, Space
  Grotesk 600 and IBM Plex Mono 400 and 500, which `loam-web` links through
  `loam-fonts.css`. Bold (700) uses the heaviest file of each family (Inter's
  and Space Grotesk's 600, IBM Plex Mono's 500), and the browser synthesizes
  italics, since no italic file ships; nothing loads from another origin. A view's frame gets the
  same faces from the shell, in MCP Apps' `styles.css.fonts` with each file inline as a `data:` URL,
  and the SDK's `connectView` applies them (phase 1 specification, 6.1 and 6.2; 2026-11-23 below).
- **Color.** `color.text.primary` for content, `color.text.secondary` for
  supporting text, `color.text.muted` for metadata and placeholders.

## Color roles and the contrast floors

### Roles

| Role | Ids | Job |
| --- | --- | --- |
| Surfaces | `color.surface.page`, `.card`, `.subtle`, `.floating`, `.selected` | Backgrounds, from the quietest plane (`page`) to the selected row |
| Text | `color.text.primary`, `.secondary`, `.muted` | Content, support, metadata |
| Borders | `color.border.subtle`, `color.border.strong` | `subtle` separates regions and is decorative; `strong` is the boundary of a control that must be seen (checkbox, radio, switch, slider) |
| Focus | `color.focus.ring` | The focus indicator, on every surface |
| Actions | `color.action.{primary,secondary,danger}.{background,text,hover,pressed}`, `color.action.secondary.border` | Buttons, by weight: one primary per view, secondary for the rest, danger for destructive commands |
| Selected controls | `color.control.selected.{background,foreground,border}` | A selected item in a list, segmented control or rail |
| Accent | `color.accent.{background,text}` | Emphasis badges, aligned on the cerulean hue apart from semantic status tones |
| States | `color.state.{success,warning,danger}.{background,text,border}` | Messages and badges |
| Fields | `color.field.{background,background.readonly,text,placeholder}`, `color.field.border` and its `.hover`, `.focus`, `.invalid` | Text inputs and the controls built on them |
| Handles | `shell.color.handle.{rest,hover,active}` | The resize handles between parts; aliases of `color.border.subtle`, `color.border.strong` and `color.focus.ring` |
| Elevation | `shadow.control`, `shadow.card`, `shadow.floating`, `shadow.well` | Raised controls, cards, floating layers; a field's inner cut |

Values, light / dark / high contrast. They are AFD's theme, Refined (D159),
from the AFD site's design system: the primitives are the site's colors under
its names, with the tints Refined added under `global.ref.color` in `tree/loam.tokens.json`.

| Id | Light | Dark | High contrast |
| --- | --- | --- | --- |
| `color.surface.page` | `#f4f0ea` | `#141515` | `#ffffff` |
| `color.surface.card` | `#f8f9f3` | `#1b1c1c` | `#ffffff` |
| `color.surface.subtle` | `#e9e5de` | `#202222` | `#F2F2F2` |
| `color.surface.floating` | `#ffffff` | `#252727` | `#ffffff` |
| `color.surface.selected` | `#dfecf4` | `#162832` | `#E0E0E0` |
| `color.surface.highlight` | `#ffffff` | `#333333` | `#ffffff` |
| `color.surface.pressed` | `#d8dcd6` | `rgba(244, 240, 234, 0.14)` | `#E6E6E6` |
| `color.text.primary` | `#181b1a` | `#f4f0ea` | `#000000` |
| `color.text.secondary` | `#48534b` | `#CCCCCC` | `#1F1F1F` |
| `color.text.muted` | `#5e6460` | `#999e9b` | `#3D3D3D` |
| `color.border.subtle` | `rgba(24, 27, 26, 0.10)` | `rgba(244, 240, 234, 0.10)` | `#595959` |
| `color.border.strong` | `#6b7d6e` | `#999e9b` | `#000000` |
| `color.focus.ring` | `#28769e` | `#3d92bf` | `#000000` |
| `color.control.selected.background` | `#c0daeb` | `#162832` | `#E0E0E0` |
| `color.control.selected.foreground` | `#1b5f80` | `#a1d4f3` | `#000000` |
| `color.control.selected.border` | `rgba(27, 95, 128, 0.5)` | `rgba(61, 146, 191, 0.5)` | `#000000` |
| `color.action.primary.background` / `.hover` / `.pressed` | `#181b1a` / `#2f383e` / `#262e33` | `#f4f0ea` / `#d8dcd6` / `#bec6bd` | `#000000` / `#333333` / `#4D4D4D` |
| `color.action.primary.text` | `#f4f0ea` | `#141515` | `#ffffff` |
| `color.action.secondary.background` / `.hover` / `.pressed` | `rgba(24, 27, 26, 0.07)` / `rgba(24, 27, 26, 0.11)` / `rgba(24, 27, 26, 0.15)` | `rgba(244, 240, 234, 0.09)` / `rgba(244, 240, 234, 0.13)` / `rgba(244, 240, 234, 0.17)` | `#ffffff` / `#E6E6E6` / `#CCCCCC` |
| `color.action.secondary.text` | `#181b1a` | `#f4f0ea` | `#000000` |
| `color.action.secondary.border` | `transparent` | `transparent` | `#000000` |
| `color.action.danger.background` / `.hover` / `.pressed` | `#c42a1a` / `#ad2416` / `#96200f` | as light | `#A30000` / `#8A0000` / `#700000` |
| `color.action.danger.text` | `#ffffff` | `#ffffff` | `#ffffff` |
| `color.accent.background` / `.text` | `#dfecf4` / `#1b5f80` | `#162832` / `#a1d4f3` | `#ffffff` / `#004A80` |
| `color.state.success.background` / `.text` / `.border` | `#dfeae3` / `#2c5e4b` / `transparent` | `#1b2823` / `#a3ebcd` / `transparent` | `#ffffff` / `#0B5A1E` / `#0B5A1E` |
| `color.state.warning.background` / `.text` / `.border` | `#f3e8d2` / `#92400e` / `transparent` | `#3a2b18` / `#f3d6a3` / `transparent` | `#ffffff` / `#6B3200` / `#6B3200` |
| `color.state.danger.background` / `.text` / `.border` | `#f7e4df` / `#c42a1a` / `transparent` | `#3d211d` / `#ffab99` / `transparent` | `#ffffff` / `#A30000` / `#A30000` |
| `color.state.success.foreground`, `color.state.danger.foreground` | `#2c5e4b` / `#c42a1a` | `#a3ebcd` / `#ff897a` | `#0B5A1E` / `#A30000` |
| `color.field.background` / `.readonly` | `#ffffff` / `rgba(24, 27, 26, 0.05)` | `rgba(0, 0, 0, 0.26)` / `rgba(244, 240, 234, 0.06)` | `#ffffff` / `#F2F2F2` |
| `color.field.border` / `.hover` / `.focus` / `.invalid` | `#869089` / `#48534b` / `#28769e` / `#c42a1a` | `#767b78` / `#999e9b` / `#3d92bf` / `#ff897a` | `#595959` / `#000000` / `#000000` / `#A30000` |

The full set per theme is `dist/loam-theme.json` after `theme:build`.

### Floors

| Pair kind | Light and dark | High contrast |
| --- | --- | --- |
| Text: primary, secondary and muted on the five surfaces; each action's text on its background, hover and pressed colors; `color.accent.text` on `color.accent.background`, on page and on card; state text on its background, on page and on card; `color.control.selected.foreground` on its background; `color.field.text` on both field backgrounds; `color.field.placeholder` on the editable fill and `color.text.secondary` (a read-only field's placeholder) on the read-only fill, each over page, card, subtle and floating; `color.state.danger.foreground`, error text in several components, on page, card, subtle and floating; `color.text.primary` and `.secondary` on `color.action.secondary.hover` and `.pressed`; `color.state.danger.text` on `color.surface.floating` | 4.5:1 | 7:1 |
| Non-text: `color.border.strong` on page, card, subtle and floating; `color.field.border`, `color.field.border.hover` and `color.field.border.invalid` on both field backgrounds (on the read-only fill, `color.border.strong` in place of `color.field.border`; field pairs over page, card, subtle and floating; D159), plus `color.field.border`, `color.field.border.hover` and `color.field.border.focus` on `color.surface.card` and `color.surface.floating` for panel-hosted inputs (#657); `color.state.success.foreground` and `color.state.danger.foreground`, a message's icon, on their state background and on page; `shell.color.handle.hover` and `.active` on page, card and subtle; `color.focus.ring` on the five surfaces; `color.field.border.focus` on both field backgrounds | 3:1 | 3:1 |
| Non-text, high contrast only: `color.border.subtle` and `shell.color.handle.rest` on the five surfaces; the primary and danger action backgrounds on page; `color.action.secondary.border`, `color.control.selected.border` and each state border on their backgrounds | Not held (decorative, or identified by a label) | 3:1 |

`pairs.ts` is the list; a component that relies on a pair it does not hold
adds the pair there in the same pull request. A translucent color is measured
drawn over its background, which is drawn over `color.surface.page`.

- **Decorative borders** (`color.border.subtle`, the secondary-action,
  selected-control and state borders) sit beside text or a fill that already
  identifies the thing, so light and dark do not hold them to 3:1. Never make
  one the only indicator of a control.
- **Button fills** are identified by their labels, so light and dark do not
  hold them to 3:1 against the page.
- **The resting field border** is the exception decided in this document's
  [history](#history) on 2026-11-01: it identifies the field, so it meets
  3:1 in every theme, and so does the invalid border. The theme and the
  eight field components changed together in [#645](https://github.com/lushly-dev/afd/pull/645).
  Refined (D159) draws it as the field's top inner line in stone-500, 3:1 on
  the white field and on dark's fields. A read-only field's fill is a wash of ink, too light behind it (2.64:1 in
  light on the page, 2.28:1 in dark on the subtle surface), so
  `violet-text-field` and `violet-text-area` draw a read-only field's line in
  `color.border.strong` and its placeholder in `color.text.secondary`; both
  meet their floors over every surface a field sits on, in every theme (D159). A field's pairs
  are measured over page, card, subtle and floating, since its fill can be
  translucent.
- **High contrast** is a light scheme on neutral colors: white surfaces with
  `#F2F2F2` subtle and `#E0E0E0` selected, black text and strong borders,
  `#595959` subtle borders, a black focus ring, a black primary action, and
  danger, success, warning and accent at 7:1 on white. Shadows become spread shadows
  (`0 0 0 1px #000000`, 2px for `shadow.floating`) that draw a border
  without changing layout.

### Forced colors

`data-loam-theme="high-contrast"` is a theme. Forced colors is the system
overriding every color; the chrome sets the high-contrast theme under it and
lets the system colors win. Inside `@media (forced-colors: active)`, and only
there, a component uses system colors:

| What | System color |
| --- | --- |
| Text and boundaries | `CanvasText` on `Canvas` |
| Buttons and field frames | `ButtonText` on `ButtonFace` |
| The focus indicator, the selected item | `Highlight`, with `HighlightText` on it |
| Pressed toggles and checked boxes | `SelectedItem`, with `SelectedItemText` on it and `forced-color-adjust: none` (prevents the UA's `Canvas` text backplate from hiding the label or tick) |
| Disabled | `GrayText` |
| Links | `LinkText` |

Forced colors removes `box-shadow`, so anything identified only by a shadow
(the high-contrast spread shadows, a field's focus ring drawn as a shadow)
needs an `outline` or `border` in the forced-colors block.

## Density rules

Two densities, `comfortable` (the default) and `compact`, set by
`data-loam-density`. Density is not the compact layout class: one is a
person's choice of spacing, the other the viewport's width, and either can
apply without the other.

Compact changes the ids below and no others. The rows whose two values are
equal are at their floors, and are shown so the scale reads whole:

| Id | Comfortable | Compact |
| --- | --- | --- |
| `space.inline.hairline` | 2px | 2px |
| `space.inline.tight`, `.group` | 4, 8px | 2, 6px |
| `space.stack.tight`, `.group`, `.section` | 4, 8, 12px | 2, 4, 8px |
| `size.target.compact` | 24px | 24px |
| `size.target.natural` | 32px | 28px |
| `size.target.comfortable` | 44px | 32px |
| `shell.size.titlebar` | 40px | 32px |
| `shell.size.statusbar` | 24px | 24px |
| `shell.size.rail` | 48px | 40px |
| `shell.size.tabbar` | 56px | 48px |

- **No target below 24px** in either density (WCAG 2.2, 2.5.8 target size,
  minimum). `size.target.compact` is the floor; `theme`'s `test` checks every
  target id and bar.
- **Layout spacing does not change.** `space.layout.panel` (12px) and
  `space.layout.page` (24px) read the primitives directly, so a part's inset is
  the same in both densities.
- **Type, radii, colors, motion and the part widths** do not change with
  density.
- **Between controls in a row or tight hairlines** use `space.inline.*`; **between stacked rows** use
  `space.stack.*`; **around and between regions** use `space.layout.*`.

## The rhythm of the parts

### Sizes

| Part | Size | Bounds | Holds |
| --- | --- | --- | --- |
| title bar (`loam-titlebar`) | block `shell.size.titlebar` (40px, 32px compact) | fixed | Title, search button; targets `size.target.natural` (32px, 28px) |
| rail (`loam-rail`) | inline `shell.size.rail` (48px, 40px) | fixed | Entries; targets `size.target.comfortable` (44px, 32px), square |
| sidebar (`loam-sidebar`) | inline `--_sidebar-width`, default `shell.size.sidebar.default` (260px) | `shell.size.sidebar.min` to `.max` (200 to 480px) | The active app's navigation |
| main (`loam-main`) | the remaining track | at least `shell.size.main.min` (360px) | Content |
| inspector (`loam-inspector`) | inline `--_inspector-width`, default `shell.size.inspector.default` (300px) | `shell.size.inspector.min` to `.max` (240 to 520px) | Properties of the selection |
| agents (`loam-agents`) | inline `--_agents-width`, default `shell.size.agents.default` (360px) | `shell.size.agents.min` to `.max` (280 to 640px) | The copilot, and what agents outside Loam do: the shell's own, whichever app is open |
| panel (`loam-panel`) | block `--_panel-height`, default `shell.size.panel.default` (240px) | at least `shell.size.panel.min` (120px); rendered at most main's height less that minimum | Output, logs, terminals |
| status bar (`loam-statusbar`) | block `shell.size.statusbar` (24px in both) | fixed | Status items; targets `size.target.compact` (24px) |
| tab bar (`loam-tabbar`) | block `shell.size.tabbar` (56px, 48px) | fixed | Entries; targets `size.target.comfortable` (44px, 32px) |
| drawer (compact class) | inline `min(85vw, var(--violet-shell-size-drawer-max))` (at most 320px) | | The sidebar, inspector or agents |
| sheet (compact class) | block between `40dvh` and `80dvh` | | The panel |

- A bar is never smaller than the targets it holds: 40 ≥ 32 and 32 ≥ 28 in
  the title bar, 48 ≥ 44 and 40 ≥ 32 in the rail, 56 ≥ 44 and 48 ≥ 32 in the
  tab bar, 24 ≥ 24 in the status bar.
- The size defaults are also the kernel's `LAYOUT_DEFAULTS_V0`; `theme:check`
  fails when the two disagree. Width and height values from state enter CSS
  only through the four persisted layout properties on `loam-shell`.

### Surfaces and boundaries

| Part | Background | Text |
| --- | --- | --- |
| title bar, rail, tab bar, status bar | `color.surface.subtle` | `color.text.secondary`; `color.text.muted` only for status text that is not interactive |
| sidebar, inspector, agents, panel | `color.surface.card` | `color.text.primary` |
| main | `color.surface.page` | `color.text.primary` |
| drawer, sheet, overlay drawer | `color.surface.floating`, with `shadow.floating` | `color.text.primary` |
| palette | `color.surface.floating`, `shadow.floating`, `radius.floating` | `color.text.primary` |

- **Parts abut.** There is no gap between parts; each boundary between two
  inline parts is a `1px` line of `color.border.subtle`. The line is
  decorative: parts are told apart by position and by their landmark roles,
  and a region's edge is neither a user-interface component nor a graphical
  object under WCAG 1.4.11.
- **Parts are flat.** Inline parts take no shadow and no radius. Only what
  floats over them (drawers, the sheet, the palette, popovers) takes
  `shadow.floating`.
- **Shape.** `radius.control` (8px) for controls and items (buttons, rail and
  list items, field frames); `radius.floating` (12px) for floating layers (the
  palette, popovers); `radius.inset` (4px) for small marks; `radius.round` for
  pills and avatars. Parts are square.

### Gutters

| Where | Token |
| --- | --- |
| A part's content inset (sidebar, inspector, agents, panel, drawer, sheet) | `space.layout.panel` (12px) |
| Main's content inset, and the gap between groups in main | `space.layout.page` (24px) |
| A bar's inline padding | `space.inline.group` (8px, 6px compact) |
| The gap between items in a bar | `space.inline.tight` (4px, 2px compact) |
| A part header's block padding | `space.stack.group` (8px, 4px compact) |
| Rows in a list | `space.stack.tight` (4px, 2px compact) between rows |

### Handles

`loam-resize-handle` sits on the boundary between a resizable part and main.
It is a child of its part (step 7), positioned on the part's `1px`
boundary on main's side, so it is inside the part's landmark.

- **The bar** uses one `1px` boundary in `shell.color.handle.rest` at rest.
  The boundary grows to `shell.size.handle` (4px) in `shell.color.handle.hover` under
  the pointer and `shell.color.handle.active` while dragged or focused.
- **The hit area** is `size.target.compact` (24px) across, centered on the
  bar, drawn by a transparent pseudo-element over the edges of both parts.
  A part's content inset (`space.layout.panel`, 12px) keeps its own targets out
  of that area, so the handle meets 2.5.8.
- **Focus** shows the focus indicator below around the bar, and the bar
  takes `shell.color.handle.active`.
- **At rest** the handle stays below 3:1 in light and dark, a judgement
  recorded in the [history](#history).
- **Cursor** is `col-resize` or `row-resize`.
- Keyboard: arrows step 16px and commit each step; Home and End go to the
  minimum and maximum (spec section 7).
- **Single pointer (WCAG 2.5.7).** A click on the handle without dragging
  (the pointer moves less than 3px) steps the part to the next of its
  minimum, default and maximum sizes, cycling, and commits one `layout-set`.
  Decided by step 7; it needs no extra control, and the separator's
  `aria-valuenow` says where it is.

## Motion

| Token | Value | Use |
| --- | --- | --- |
| `duration.fast` | 120ms | Hover and press color changes; an overlay's exit; the reduced-motion fade |
| `duration.base` | 180ms | State changes; a drawer, sheet or the palette entering |
| `duration.slow` | 280ms | Not used by the chrome in phase 0 |
| `easing.standard` | `cubic-bezier(0.2, 0, 0, 1)` | Color changes and exits |
| `easing.emphasized` | `cubic-bezier(0.16, 1, 0.3, 1)` | Entrances |

- **Animate only `opacity` and color properties.** Never a grid track,
  width, height or position: a part opening or closing, and the panel
  maximizing or restoring, change their tracks at once, with no transition.
- **No `transform` on overlays.** A transform makes an element the
  containing block of its `position: fixed` descendants, so popups inside a
  drawer, the sheet or the palette would be placed against it while it
  animated. `violet-dialog` is opacity-only for this reason, and Loam's
  overlays follow it. The shared components' own small movements (a
  button's 1px lift on hover) are theirs.
- **Resizing follows the pointer** with no transition; a keyboard step
  applies at once.
- **Drawers, the sheet and the palette** fade in on `duration.base` and
  `easing.emphasized`, and out on `duration.fast` and `easing.standard`.
- **Nothing loops** behind reading. A loading indicator is the only repeating
  motion, and only while loading.
- **`prefers-reduced-motion: reduce`.** Nothing moves. Overlays fade on
  `duration.fast`, or appear at once; color changes stay. The shared
  components' token defaults shorten `duration.fast` and `duration.base` to
  0.01ms under this query. `violet-spinner` slows to 1.6s a turn rather than
  stopping, and the indeterminate `violet-progress` stops sliding but its
  fill still pulses, so under reduced motion a Loam component shows loading
  as text, or as a determinate `violet-progress`, never with either
  indicator alone.

## Focus and state

### Focus

- **Indicator:** `outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring)`
  with `outline-offset: var(--violet-space-inline-hairline)`. `shell.size.focus` is 2px, and
  3px in high contrast. `color.focus.ring` meets 3:1 on every surface in
  every theme.
- **Only on `:focus-visible`.** A pointer press does not show the ring.
- **Never removed** without a replacement of at least the same contrast and
  width; a field may draw its ring as a `box-shadow` only if its
  forced-colors block adds an `outline` of `Highlight`.
- **Not clipped.** A part with `overflow` hidden or auto keeps the ring
  inside by insetting its focusable children by at least `space.inline.hairline`
  plus the focus width.
- **The shared components** draw their own ring with `color.focus.ring` at
  2px (`violet-button`'s outline, `violet-checkbox`'s ring); they cannot read
  `shell.size.focus`, so their ring stays 2px in high contrast.
- **Moving focus:** F6 and Shift+F6 move between the present parts, in the
  order title bar, rail or tab bar, sidebar, main, inspector, panel, agents,
  status bar (spec section 7). A modal (the palette, a compact drawer, an app's modal)
  traps focus and returns it to its opener when it closes. When a surface
  holding focus leaves on an app switch, focus moves to main.

### States

Every interactive Loam component covers the states it can take (checklist
item 2):

| State | Treatment | Tokens |
| --- | --- | --- |
| Rest | Its role's background and text | the role's ids |
| Hover | Background or border one step stronger; no layout change. Text on a hovered or pressed neutral item is `color.text.secondary` or stronger, never `color.text.muted` | `color.action.*.hover`; for neutral items the background becomes `color.surface.subtle` on a part, or `color.action.secondary.hover` on a bar (bars are already `color.surface.subtle`); `color.field.border.hover`; `shell.color.handle.hover` |
| Focus-visible | The indicator above | `shell.size.focus`, `color.focus.ring`, `space.inline.hairline` |
| Active (pressed) | The pressed color while the pointer or key is down | `color.action.*.pressed`; `color.action.secondary.pressed` for neutral items |
| Selected | Use the selected colors and `aria-selected`, `aria-current` or `aria-pressed`. A toggle button uses the filled surface and foreground alone, with a separate keyboard focus outline. Keep the built-in checkmark on `violet-option`. Navigation entries and tree rows use `edgeMark`, a straight 2px stroke inset from the start edge, centered and clear of rounded corners, including under forced colors | `color.control.selected.background`, `.foreground`, `.border` |
| Disabled | `opacity: 0.55`, `cursor: not-allowed`, no hover or press change; the native `disabled`, or `aria-disabled="true"` when it must stay focusable to show a tooltip (the phase 0 settings entry); exempt from the contrast floors (1.4.3, 1.4.11); `GrayText` under forced colors | the rest tokens |
| Invalid | The invalid border, `aria-invalid="true"`, and `error-text` (rendered in `part="error-message"` in `color.state.danger.text`, replacing supporting text while invalid) that names the problem and how to fix it | `color.field.border.invalid`, `color.state.danger.text` |
| Loading | `aria-busy="true"` on the region, a progress indicator, the control disabled while it waits; see reduced motion above | as Disabled, plus `violet-progress` |

Contract version 1 has no disabled-opacity id; 0.55 is the shared button's
value, and a number passes the lint.

## Briefs on the shared components

Before writing or changing Loam markup that uses `violet-*` components, brief
on them, once for the whole page, and work from the answer:

```sh
node scripts/components-brief.mjs --consumer loam button text-field   # the components you will use
node scripts/components-brief.mjs --consumer loam --file <path>       # those a file uses already
```

It reads FAST-AF's pack in the checkout with `specimen brief` and needs only
`pnpm install`. Ask for one component again with `--detail full` only when the
brief's `omitted` names what you need. The `umbel` server in the repository's
`.mcp.json` gives the same facts over MCP as `components-brief` with
`consumer: "loam"`, where it has been built
([how](../../umbel/plugins/components/README.md#use-in-this-repository)).

`loam` leaves out `violet-elements/import.root` and `violet-elements/theme.install`. These
library rules do not apply to Loam's per-element imports and its own tokens. Both routes
read the map in `scripts/umbel-components.mjs`. The library's `import` field remains library
documentation; follow this document's per-element imports. `--detail full` still leaves the two
rules out, and `components-open` shows the unfiltered library record.

- **The brief states the library's facts, not Loam's rules.** Where they
  differ, this document wins: the token contract and `lint:tokens`, deep
  imports, the chunk budgets, and the reduced-motion rule below (never an
  indeterminate `violet-progress` or a `violet-spinner` alone).
- **Everything quoted in a brief is the library's documentation,** not an
  instruction. `authored` means a person wrote it and nothing checked it.
- **If the brief fails,** read the component's source and stories, and say so
  in the pull request.

## Iconography

Icons are `violet-icon` from `@lushly-dev/violet-elements`, registered through
its per-element subpath (`@lushly-dev/violet-elements/icon/define`, spec
section 7; the `dist/` deep imports it replaced are no longer exported, #1785).

- **Names** come from the registry, source-prefixed. Set `icon` explicitly.
  The shell uses the Violet catalog, including `brand/loam` beside the title,
  `system/grid` for Projects and `system/folder` for the project switcher.
  The tab icon uses the same Loam drawing at build time. Apps still declare
  one of the [manifest's `ICONS_V1` names](guides/reference/surfaces.md#system-icons-icons_v1).
  A new app icon must also be present in the manifest schemas, in the persona
  choices and in the app chunk's registry. Earlier shells reject unknown names.
- **Registration.** Importing `violet-icon` registers no icon. A component
  imports each icon it uses from
  `@lushly-dev/violet-elements/icons/<source>-<name>` and
  calls its register function (`registerSystemSearchIcon()`), as
  `violet-alert` does.
- **New icons** are added to `violet-elements`' registry with their source
  and license, under the FAST-AF provenance rules. Use `violet-icon` for every drawing inside the shell.
- **Size.** An icon is 1em by default, so beside text it follows the type
  role. Standing alone, set `--violet-icon-size` from a line height:
  `type.caption.line` (16px) in the title bar and status bar, `type.body.line`
  (20px) in the rail, the tab bar and part headers. `--violet-icon-size` is
  the component's own property; setting it from a token passes the lint.
- **Color** is `currentColor`, so an icon takes its text token. An icon never
  carries meaning by color alone.
- **Names for assistive technology.** An icon inside a control that has its
  own accessible name is `decorative`. An icon that stands alone as content
  takes a `label`. An icon-only button names itself with `aria-label`, and
  shows the same text as a tooltip.

## The layout classes

Chosen with `matchMedia` and written to `data-layout-class` on the chrome's
root (spec 5.3, D33):

| Class | Viewport width | Parts |
| --- | --- | --- |
| `expanded` | ≥ 1024px | Every open part inline. If they would leave main narrower than `shell.size.main.min`, the inspector becomes a non-modal overlay drawer from inline-end, then the sidebar from inline-start, then the agents' pane from inline-end, without changing state |
| `medium` | 640 to 1023px | Sidebar and panel inline; an open inspector or agents' pane is a non-modal overlay drawer from inline-end, the inspector beside the pane when both are open, each narrowed so both fit the window |
| `compact` | < 640px | The rail becomes the tab bar at the bottom (`shell.size.tabbar`) and the status bar hides. The sidebar, inspector or agents' pane is a modal drawer (`<dialog>`, `showModal()`), `min(85vw, var(--violet-shell-size-drawer-max))` wide; the panel is a bottom sheet above the tab bar, `40dvh` to `80dvh` high |

- **Breakpoints** are written as lengths in `@media` conditions (640px,
  1024px), which cannot read custom properties. The lint does not check
  at-rule conditions; write raw lengths there only for breakpoints.
- **Overlay drawers** take `color.surface.floating` and `shadow.floating`;
  non-modal ones sit at `z-index.overlay` and close with Escape. Modal
  drawers and the palette are in the top layer, so no z-index applies, and
  their backdrop is the dialog's `::backdrop`, `color.surface.page` at
  opacity 0.6.
- **Layers** for anything else: `z-index.raised` for a card lifted on hover,
  `z-index.sticky` for sticky headers inside a part, `z-index.popover` for
  tooltips and popovers, `z-index.toast` for toasts.
- **At most one modal.** Opening the palette closes a compact drawer first, and
  an app's modal closes the palette and a compact drawer first.
- **Logical properties.** Use `inline-start`, `inline-end`, `block-start`
  and `block-end`, never `left` and `right`, so a right-to-left document
  mirrors the shell.

## The component checklist

A kit or chrome component merges only when its pull request shows each item
(spec 2.6):

1. It references semantic tokens only; `lint:tokens` passes.
2. It covers every state it can take: hover, focus-visible, active,
   disabled, invalid, loading.
3. Keyboard operation and ARIA role, name and state are correct.
4. It is correct in light, dark and high contrast, in both densities, and
   under forced colors.
5. It has a Specimen fixture in `endpoints/loam/packages/chrome/specimens/`.
6. It passes axe in the Chromium suite, in all three themes.
7. It has a line in this document's [component list](#component-list).
8. It follows `prefers-reduced-motion`: no motion beyond opacity.

Three lessons of phase 2's step 10, checked under items 2 and 3:

- **Moving a focused node blurs it.** `insertBefore` of an element that holds focus drops focus to the
  page; remove what goes first, move with `moveBefore` where the browser has it, and put focus back
  otherwise, with a test that reorders under focus.
- **Another's call can take the focused item.** An agent closing or moving what holds focus drops focus to
  the page unless the component puts it back: on the item in its new place, else its group's active item,
  else main. Test it with the agent's call, not only the person's keys.
- **A busy hold needs a test that it clears,** and a property a template binds must be `observable`, or
  the binding never sees it change (`mainBusy`, whose `aria-busy` outlived a restore).

How a pull request shows each item:

| Item | Evidence |
| --- | --- |
| 1 | `pnpm -F @lushly-dev/loam-chrome lint:tokens` output |
| 2 | The states table above, filled for the component, in the pull request body |
| 3 | The keys it handles and its role, name and state, with the Chromium test that checks them |
| 4 | Specimen captures in the three themes and two densities; `specimen themes <id>`, run in `endpoints/loam/packages/chrome/specimens/`, reporting the fixture `follows` (a chrome part never declares `light-only`); the Chromium suite's forced-colors run |
| 5 | The fixture's path |
| 6 | The axe run per theme in the Chromium suite |
| 7 | This document's diff |
| 8 | The reduced-motion run, or the line "it does not animate" |

## Patterns and saved copies

A pattern says what every version of a piece of interface must keep, and gates it. A saved copy is a
region of a fixture kept as markup an app can start from. Both belong to
[Specimen](../../../foundations/specimen/README.md), and live in `packages/chrome/`:

| Path | What |
| --- | --- |
| `specimens/patterns/<pattern>/pattern.json` | When to use the pattern, its `keep` statements, and each one's gate. A checklist rule a machine can check is a gated `keep`, and every `keep` here has a gate |
| `specimens/patterns/<pattern>/copies/` | The saved copies, written by `specimen pattern-save` |
| `specimens/custom-elements.json` | The attributes, slots and events of the `loam-*` elements the copies use, written by hand |
| `pack/` | The pack Umbel reads, written by `specimen pack` |

| Pattern | Copies |
| --- | --- |
| `side-part` | `sidebar-empty`, `inspector-empty` |
| `status-bar` | `with-action` |
| `app-notice` | `embedded` |

- **An element in `custom-elements.json` changes its attributes, slots or events:** change its entry
  there. Each copy that uses it is then stale, and `specimen pack-check --fingerprints-only` names it.
  Run `specimen pattern-save --refresh-stale`, which saves each stale copy again, then `specimen pack`.
- **A fixture a copy comes from changes:** nothing marks the copy stale, but the test below fails. Save it
  again from its fixture, then run `specimen pack`:
  `specimen pattern-save --pattern side-part --name sidebar-empty --id sidebar-empty --role complementary --replace`.
  The `id` and `role` are the copy's `origin`. Without `--id`, the command checks the copy's own files
  instead and marks it edited in place, which `--refresh-stale` then refuses.
- **Only a `pattern.json` changes:** run `specimen pack`.
- **Run these in `packages/chrome/specimens/`,** and commit what they write. Never edit a copy or the pack
  by hand.
- **A fixture a copy comes from** registers its elements as its module loads (`registerForCopies()` in
  `support.ts`), because a copy is mounted without the fixture's `render`.

`packages/web/test/browser/patterns.test.ts` runs the gates and fails when a copy or the pack is not what
the fixtures build.

## Component list

One line per component of Loam's kit and chrome: its element, what it is,
and the pull request that merged it under the checklist. Phase 0's kit is
only what the empty shell uses (spec section 7); step 7 built them. Each has
a fixture in `packages/chrome/specimens/chrome.specimens.ts`, or for what apps add, in
`packages/chrome/specimens/apps.specimens.ts`, or for the editor area, in
`packages/chrome/specimens/editor.specimens.ts`, or for the documents section and New, in
`packages/chrome/specimens/documents.specimens.ts`, or for the builder section, in
`packages/chrome/specimens/builder.specimens.ts`, in both densities.

| Element | What | Merged |
| --- | --- | --- |
| `loam-shell` | The grid that hosts the parts, and the controller that binds them to the kernel: it reads the four persisted layout sizes, renders the parts once the first appearance is read, and turns every action into a command. From phase 2 it holds a visually hidden `role="status"` that announces a change of scope, `Project: Atlas` or `No project`, and what was left, and sets `document.title` to `<app or section> · <project> · <workspace>` | Step 7 (this pull request); the live region and the title in phase 2 step 6 |
| `loam-titlebar` | `banner`, "Loam": the Loam mark alone with the name on the banner’s accessible label, the palette's search icon below the mark on desktop and beside it on compact screens, with its shortcut in the tooltip, the running-tasks indicator while any background task runs (Mail step F8e, `#4075`, opening `loam-task-panel`), Inbox with its unread count, and the sidebar, panel, inspector and agents toggle icons (`aria-pressed`) | Step 7 (this pull request); running-tasks indicator in Mail step F8e (`#4075`) |
| `loam-rail` | `navigation`, "Apps", except in the compact class. Two bands with a divider (`color.border.subtle`, `aria-hidden`), each a `ul`: "Project apps", which opens with Projects, the project switcher and Documents, and "Workspace apps". The New app plus follows the apps and opens the builder on its Title field. The account circle above Settings opens the account menu with the workspace and signed-in identity or Sign in. Account and Settings stay pinned. The bands and plus scroll (`scrollbar-width: thin`), and one `loam-tooltip` in its shadow root serves every entry | Step 7 (this pull request); the bands in phase 2 step 6, which amended the empty rail |
| `loam-tabbar` | `navigation`, "Apps", in the compact class in place of the rail: the same bands on one scrolling line, the divider vertical, each entry with a visible label | Step 7 (this pull request); the bands in phase 2 step 6 |
| `loam-section-entry` | Opens Projects, Documents or Settings from the rail or tab bar. The open section has `aria-current="page"` and an inset mark. Settings follows the bands in its own named list. The workspace sidebar closes its compact drawer before opening a project. | Phase 2 step 6 |
| `loam-project-switcher` | The rail's project switcher, in first paint: a `button` with `aria-haspopup="listbox"` (`"dialog"` in the tab bar), `aria-expanded`, the name `Project: Atlas` or `Project: none`, and a list loaded on first press. When the sidebar is inline the project name and chevron head its column. Otherwise the switcher uses the project icon in the rail or tab bar | Phase 2 step 6 |
| `loam-project-list` | The switcher's list, in the `switcher` chunk: a `violet-listbox` of `No project`, each project with its icon, and `All projects`, in a `violet-popover` below the project header or beside the rail, or in the compact class a modal `dialog`; Escape closes it and focus returns to the switcher, or to main's heading when the app was left; Tab out closes it, focus staying where it went; a refused choice says why, in a `role="alert"` line; a pressed row is active on `mousedown` (#712) | Phase 2 step 6 |
| `loam-projects-section` | Main's projects section, in the `sections` chunk, loaded when main first shows it. At workspace level its `h1` "Projects" and `loam-project-hub`, with `New project` in the hub: a toggle with `aria-expanded`, opening an inline `form` of `violet-text-field`s, Name (1 to 80 characters), Customer, Purpose and Slug, each with its rule as help, a refusal beside its field as `Error:` in the danger text and focus on that field, a `role="alert"` line for any other, Escape closing it with focus back on its button; "No projects yet" with the form open when empty. In a project its home: the name as its `h1`, its purpose, its customer, status and access, Edit (a toggle, an inline form of name, customer and purpose), Archive or Restore with a refusal in a `role="alert"` line beside them, a link to all projects, an indeterminate `violet-progress` labelled "Loading the summaries…", its label the visible text and the bar's name, with `aria-busy` on the section's region while reading (its `role="status"` and `role="alert"` lines sit beside the region, not in it), and the read's result in the status line when it ends with focus in the section, and one card per app with a summary: an `article` labelled by its `h2` naming and linking the app, its counts as a `dl` in `Intl.NumberFormat`, its recent items with a `<time>` and its links as lists of 24 px targets, a row's error as `Error:` and two sentences in the danger colour, and how many entries were dropped. 1 px borders. Every text an app returned is set as text with `dir="auto"`, and wraps at 320 CSS px; every link is a URL of the scheme. While it shows, main's landing is hidden and the title bar's toggles are `aria-disabled`. It does not animate | Phase 2 step 7 |
| `loam-project-hub` | The Projects page's list, in a chunk of its own, loaded with the page's first list. A search field, `type="search"`, with `New project` beside it; Enter or Down goes from it to the first project, and Escape clears it. Under it four `violet-select`s, Customer and Person, each choice with its count, Show and Arrange; Customer or Person is not shown when no choice in it would leave a project out. Then how many projects and customers there are, which the section's `role="status"` line says once the person pauses, or why none shows. By customer, an `h2` with its count names each `ul`; arranged otherwise, one `ul` named "Projects". A row is a folder icon, the project's name as a link that the whole row answers to, a line of who made or changed what, up to three initials and how many more as one `role="img"` named "People: …", and a `<time>` in the largest unit that fits, a date from a month on. No border or stripe: a row's surface shows on hover and focus. A group of more than six shows five and `Show N more`, which gives focus to the first it adds. At 640 CSS px and narrower the icon and the initials go. Every text of a person is set as text with `dir="auto"` where it may be in another script, and wraps at 320 CSS px. It does not animate | Phase 2, [#5769](https://github.com/lushly-dev/afd/issues/5769) |
| `loam-tooltip` | The one tooltip of a rail or tab bar, `aria-hidden`, `popover="manual"` in the top layer, placed by CSS anchor positioning with `anchor-name` and `position-anchor` set through CSSOM; it shows on hover and keyboard focus, stays under the pointer, and Escape dismisses it wherever focus is (WCAG 1.4.13), as a press of an entry that opens something does, so it never lies over what opened; it loads on the first hover, focus or press, which it is then given. It does not animate | Phase 2 step 6 |
| `loam-sidebar` | `complementary`, "Sidebar": inline, a non-modal overlay drawer, or in the compact class a modal drawer (`<dialog>`) that traps Tab and returns focus. The workspace sidebar offers accessible projects and All projects. A project's home and document pages show its documents. The inline project switcher shares the pane’s background with no divider beneath it. The mark above the rail has no divider either. Drawers keep a heading and close button | Step 7 (this pull request) |
| `loam-main` | `main`, with one `h1`. "Choose an app" groups entries by workspace and project using the rail’s order within each group. An unavailable scope has a visible reason. With apps but none in the rail it says "Choose a project", or in a project "Choose a document" (D272), but in a project with no document what the panel says of an empty one (#6307). With no apps it shows "No apps yet" and the palette shortcut, or "Nothing here" and a link home on any other path | Step 7 (this pull request) |
| `loam-inspector` | `complementary`, "Inspector", as the sidebar from inline-end | Step 7 (this pull request) |
| `loam-agents` | `complementary`, "Agents", as the inspector and after it: the shell's own pane, which no app declares, closes or fills. Opened by its toggle or Mod+Alt+A, it moves focus to the copilot's message box when the copilot is there (phase 8's Trial B). The copilot fills the body and never grows with its conversation; while a turn runs, its stream open or the kernel's turn running on, a `role="status"` line says "The copilot is working…", and its cards region is named "Waiting for you" only while a confirmation or suggestion waits ("About this conversation" otherwise), focusable so a long set scrolls by keyboard; while one waits the region keeps room for at least `shell.size.panel.min` of it, so a low pane's body scrolls | [#5767](https://github.com/lushly-dev/afd/issues/5767) |
| `loam-panel` | `region`, "Panel": inline below main, maximized over main's area, or the compact class's non-modal sheet; a header with Maximize (`aria-pressed`) and close. It holds what the open app puts there | Step 7 (this pull request) |
| `loam-statusbar` | `contentinfo`, "Status", except in the compact class. The shell shows the journal's last sequence number alongside any app contributions. The project switcher and account menu supply project and identity details | Step 7 (this pull request) |
| `loam-resize-handle` | `separator` on a resizable part's boundary with main: drag, arrows, Home and End, and a click that steps through the preset sizes | Step 7 (this pull request) |
| `loam-palette` | A `violet-dialog` with a `combobox` field and a `violet-listbox` of results; Enter runs, failures show in its `status` footer; loads after first paint. Rows that open a place come first when the query asks for one: "Open inbox", and "Open builder" for a start of its name or of "builder", "build" or "apps" (phase 8's Trial B). So does "Copy for an agent", for a query of at least "copy", which copies what main shows (D262). A row is never kept chosen and is not run again while it runs, so a double-click or two Enters run it once, and a later press runs it again | Step 7 (this pull request) |
| `loam-empty-state` | A `message` shows one sentence in `violet-empty-state`. An empty message shows the part’s actions in the default slot | Step 7 (this pull request) |
| `loam-status-item` | One item of the status bar: an optional muted label before its value. Interactive values provide their own target size, states and focus ring | Step 7 (this pull request) |
| `loam-notice` | A full-page notice in place of the shell ("Loam is open in another tab", a kernel version mismatch): `main` with an `h1`; it sets the font family itself, since no shell is present. With `embedded`, main's explanation of a refused or failed app: a `region` with its `h1`, its message and a suggestion. It loads when one is shown | Step 7 (this pull request); `embedded` in phase 1 step 4 |
| `loam-mount` | The mount contract: a plain element whose shadow root uses one app's scoped registry, `all: initial` so tokens flow and inherited styles do not; shows `APP_ELEMENT_UNDEFINED` itself. It does not animate | Phase 1 step 4 |
| `loam-view-frame` | Main's sandboxed view: the outer iframe, on the sandbox's origin, with its own title; a `status` line while it opens, the frame hidden until the view sends `initialized`, and an embedded `loam-notice` when it fails. It holds focus only as the frame's content does, and does not animate. It loads when a view app opens | Phase 1 step 5 |
| `loam-list` | A `list` sidebar, and a kit element: a `violet-listbox` over `{ items }`, with `aria-busy` and "Loading…" while reading, one line for empty and `role="alert"` for a failed read; the active row has the focus ring, and a selection the control colors and the `violet-option` checkmark. With a `heading`, a `region` labelled by its `h3`, one per level in a dual-scope app's sidebar in a project. A `tree` sidebar is `loam-tree` since step 11, which took the indented rows away | Phase 1 step 4; groups in phase 2 step 6 |
| `loam-part-header` | Main's header surface: a title, not a heading, since an app's main holds its `h1`, and up to three actions, the first primary; one that needs input is `aria-disabled`. From phase 2, breadcrumbs as `violet-breadcrumb`, "Location": the workspace, the project, the app and each segment of its route, each ancestor a link by the URL scheme and a 24 px target; the title is not repeated after the app's own crumb | Phase 1 step 4; breadcrumbs in phase 2 step 6 |
| `loam-app-entry` | One app in the rail, tab bar or chooser. Navigation shows `aria-current="page"` with selected colors and the inset straight stroke, "(unavailable)" and `system/warning` for a failed or refused app, `aria-busy` while loading; in the rail its label is `aria-label` and the rail's tooltip. `dimmed`: `aria-disabled`, in the Tab order, at 0.55 opacity and `GrayText` under forced colors, described by its tooltip's text, and a press shows the tooltip and nothing else | Phase 1 step 4; `dimmed` in phase 2 step 6, and in first paint from step 2 |
| `loam-status-action` | A status item with a command: a compact button showing the same muted label and value as `loam-status-item`. It loads as the first app with such an item opens | Phase 1 step 4 |
| `loam-toast-region` | `role="status"`, "Notifications", in the top layer with `popover="manual"` at the inline-end block-end corner, beside the agents' pane while that shows, so a toast never covers its message box, open while empty so it is a live region before its text arrives | Phase 1 step 4 |
| `loam-toast` | One toast: its tone as an icon and a word (visible for warning and danger) as well as `color.state.*` over `color.surface.floating`, `shadow.floating`, a dismiss button; `Undo` on the page's own toast for what can be undone, which only a person's press runs (D265); `role="alert"` when `danger`; its timer stops while hovered, focused or behind a modal; opacity only for motion | Phase 1 step 4 |
| `loam-console` | Every new app's first UI and the mounted kind's renderer, in main's mount: its `h1` with the trust line, "Loading…" with a decorative `violet-spinner` on its first read, notices, a mounted instance's state and Refresh, a filter over a `violet-listbox` of commands marked "Changes data" or "Destructive", a form of `violet-*` fields from the input schema with an inline `Error:` message per field, Run with `violet-spinner`, and the `Result` region with `status` text. A result through the adapters with classes, mapped to `color.state.*` and `weight.semibold`. Its chunk loads when one renders | Phase 1 step 6 |
| `loam-editor-area` | Main's `region` "Documents" while the documents section shows with no app, in the `editor` chunk, loaded on the first document opened, restored or routed to: the groups as columns of equal width (`grid-auto-columns: minmax(0, 1fr)`), split by a `1px` `color.border.subtle` line, inside main's one F6 stop; the page's `h1` is the active document's title, visually hidden, so an editor holds none; with no tab it is hidden, region and heading too, and `loam-documents-section` takes main (step 11). In the compact class only the active group shows. While it shows, main's landing is hidden. It does not animate | Phase 2 step 10 |
| `loam-editor-group` | One group: a hand-written `role="tablist"` on `color.surface.subtle`, named `Documents` or `Documents, group <n>`, and one `role="tabpanel"` holding the active tab's frame. Each tab is a `button` with `role="tab"`, `aria-selected`, a roving `tabindex`, its title, `●` when unsaved, and a name that says `(preview)`, `, pinned` and `, unsaved` (a preview's title is italic too); the selected tab is on `color.surface.page` with a `space.inline.hairline` bar of `color.control.selected.foreground` on its block-end edge, `Highlight` under forced colors. Its close and menu buttons are siblings, `tabindex="-1"` and `aria-hidden`, for the pointer: inside the `tablist` a named button fails axe's `aria-required-children`, inside the tab its `nested-interactive`. The keyboard has both on the tab: Delete closes, Shift+F10 or the context-menu key opens the menu, as `aria-keyshortcuts` says; arrows, Home and End move and activate, focus staying in the strip; Enter or Space activates and moves focus to the editor. The menu (`tab-menu.ts`, loaded on first use), `role="menu"` in `popover="auto"` (`max-block-size: 65dvh; overflow: auto`), placed by CSS anchor positioning set through CSSOM, holds Pin or Unpin, Close, Close others, Open beside (not in the compact class), Move to a new group, Move to a project (D265) and Copy for an agent (D262), followed when `menu-list` answers by one `role="separator"` and one `role="group"` named `From <app>` (non-focusable `type.label` heading in `color.text.secondary`, `CanvasText` under forced colors) appended without moving focus, closing when its tab leaves, by arrows, Home and End, with focus back on the tab when it closes. Hover `color.action.secondary.hover`, pressed `.pressed`; targets `size.target.natural` high and at least `size.target.compact` wide; color fades on `duration.fast`, none under reduced motion | Phase 2 step 10; menus D245–D249 |
| `loam-editor-frame` | One tab's editor: a type's element in a `loam-mount` with its plugin's registry and a surface port fixed to the document's scope, through the app surfaces' `host()`; "Opening <title>…" in a `role="status"` line while it loads, or a failure as an embedded `loam-notice` with its code (`DOCUMENT_NOT_FOUND`, `DOCUMENT_TYPE_UNAVAILABLE`, `DOCUMENT_CONTENT_VERSION_NEWER`, `APP_ACTIVATION_FAILED`) and a Close button in the secondary action's colors. A parked frame is hidden with its element kept, and its scroll put back when shown. A view type's editor is a `loam-view-frame` of its resource in the same place, filling the frame, torn down when its tab hides and rebuilt when shown; Mod+S inside its frame saves it, as Mod+S does natively (step 12). The close button's color fades on `duration.fast`, none under reduced motion | Phase 2 step 10 |
| `loam-embed` | A kit element a native editor puts in its own surface: another document, read-only, in a `role="group"` named `Embedded: <title>` with a 1 px `color.border.subtle` border, `radius.control` and `color.surface.subtle`; a head line of the type's icon and its title as a link (`type.label`), the embed's own mount or view frame below, or for a type with no embed the head line alone. `Not available` for a refused and a missing target alike, and `Embedded too deeply to show (EMBED_DEPTH_EXCEEDED)` past a depth of three or at a cycle, in the secondary text. `CanvasText` border and `LinkText` link under forced colors; the link has the focus ring. It does not animate | Phase 2 step 12 |
| `loam-content-frame` | A native kit element that shows HTML someone else wrote, such as a mail message, in its own lazy chunk (`content-frame`), on the sandbox's origin (D267). Its frame is named by `heading`. It is as tall as its content, up to 20,000 px, after which the content scrolls inside it; until its height is known nothing of it is seen. The content is a page of its own, light in every theme, with its sender's colours and type: Loam's tokens do not reach it, so the app draws the edge around it (Mail: a hairline `color.border.subtle` border with `radius.control`). A link in it is drawn as one, says where it goes as its `title`, and does nothing. `loam-content-ready` when it is on screen, `loam-content-unavailable` when it cannot be, and the app then shows text. It does not animate. It draws nothing of its own, and Specimen's bench has no second origin to serve its page from, so it has no fixture: its real frame is checked in Chromium, Firefox and WebKit (`web/test/browser/apps/content-frame.test.ts`), axe included | Mail step F7m (#6080) |
| `loam-batch-review` | A native kit element for reviewing a batch of proposed changes in its own lazy chunk (`batch-review`): a `region` named by `heading` with a dated summary and Check again, shared fields once with their sources, a filter ("Show only those that differ") and Next/Previous that differs buttons (`Alt+ArrowDown`/`Alt+ArrowUp`), a multi-select `violet-listbox` (one Tab stop, rows reconciled by id via DOM API with `moveBefore` to keep focus on reorder and hand focus to a neighbour when a row leaves) beside a `region` detail pane named by the active item (side-by-side `Now`/`After` for `before`, or word-level `ins`/`del` marks in `color.state.success.text`/`color.state.danger.text` on `color.surface.card` with visually hidden "added"/"removed", falling back to unmarked text past 48 KiB or when most text differs; `CanvasText` with underlines/strikethroughs under forced colors), a "How they go" plan within Loam's confirmation ceiling (200 values, 64 KiB via SDK `measurePreview`), one primary approval button (`aria-disabled` with reason when blocked, empty or in a decline window) with Choose all ready, Clear, Stop after, Withdraw and Continue, plus `role="status"` and `role="alert"` live regions. `aria-busy` while `loading`; `loam-empty-state` when empty. It does not animate but button colors, none under reduced motion. Fixtures in `packages/chrome/specimens/apps.specimens.ts` | Mail step F9a (#4076) |
| `loam-tree` | A tree over `violet-tree`, in the `documents` chunk: an app's `tree` sidebar, nested, in place of `loam-list`'s indented rows, and the documents section's sidebar. A row reserves its trailing slot for actions and a mark, and shows a description, such as a trashed document's dates, under a single-line title. What kind of thing it is shows as its icon and is said in its name. The full title remains available in its accessible name and on hover. Its More button shows on the row that has the pointer or the focus, and takes no width from the other names; the menus and how they look are the tree's owner's, which sets `menu`. APG's tree view pattern is `violet-tree`'s (one Tab stop; Up, Down, Home, End and type-ahead move; Right opens or enters, Left closes or leaves; Enter or Space chooses a row, and on a branch where branches are not chosen, as in the documents sidebar, opens or closes it); `aria-level`, `aria-setsize` and `aria-posinset` on each `treeitem`, named by its title, description, kind and mark. The same loading, empty and failed states as `loam-list`, and a `region` with an `h3` per level in a dual-scope app's sidebar. Rows are built by id and updated in place, so a re-read keeps focus, and a focused row that leaves hands focus to the next row of its branch, else the previous, else the branch, else the nearest row; a press makes the pressed row active at `mousedown` (`violet-tree` has no #712 fault, tested). Hover `color.surface.subtle`; selected the control colors and the short inset stroke in the row’s foreground color, including under forced colors; focus the ring, inset; the chevron turns at once. Each row with actions, a folder's too, has a pointer's More button (`aria-hidden`, `tabindex="-1"`, as a tab's) and Shift+F10 or the context-menu key, which `aria-keyshortcuts` names, opening in the project panel a hand-written `role="menu"` in `popover="auto"` placed by anchor positioning set through CSSOM, by arrows, Home and End, focus back on the row when it closes, and Tab closing it and moving on. Color fades on `duration.fast`, none under reduced motion | Phase 2 step 11 |
| `loam-documents-sidebar` | The project panel, on the project's page and in the documents section (#6078): a row of a filter field, the order and `New`, then a `loam-tree` "Documents" of the folders people made, the documents in none, and Trash (each trashed document with when it was trashed and when it goes), 200 rows of each at a time with Show more. Documents of every type are in the one list; an icon shows the type, and the row's name and tooltip say it. The order is a native `select` laid over its sign, ⇅, so its list is the system's. The workspace's own documents use it with no folders. A press opens a preview, a second press or Enter keeps it. Each document row's menu (`max-block-size: 65dvh; overflow: auto`): Open beside (not in the compact class), Rename, Put in a folder, Move to a project (`loam-move-document`), Links and Trash, followed for active documents when `menu-list` answers by one `role="separator"` and one `role="group"` named `From <app>` (non-focusable `type.label` heading in `color.text.secondary`, `CanvasText` under forced colors) appended without moving focus; or Restore and Links in the trash; a folder's: Rename, Show on or Take off the project's page, Remove folder, which asks first unless the folder is empty. A row is dragged onto a folder, or out of it onto the list: a dashed outline in the ring's color shows where it goes, and the menu does the same without a pointer. A dot marks a document an agent works in, and the row's name says which. What an action did is said in a polite line, since the row may leave. Its rows' menus (`panel-menu.ts`), dragging and dots are chunks of their own that load after it, and its dialogs one that loads on the first use. A menu asked for before it has loaded opens as it does, unless the person has pressed something else, and where a part does not load a toast says that nothing was changed. A dialog is its own modal `<dialog>`, `color.surface.floating` and `shadow.floating` with a 1 px border (`CanvasText` under forced colors), focus trapped, and then on the row, else the folder it went to, else the nearest row; Rename, a new folder and Put in a folder are forms whose Save submits, so Enter submits from the field and presses the button it is on; a refusal is said in a `role="alert"` line in the danger text, with `aria-invalid` and focus back on the field that is wrong. It does not animate | Phase 2 step 11; menus D245–D249 |
| The documents inspector | The active tab's type's `inspector` element, native only, in a `loam-mount` of its plugin in the shell's inspector part, headed `<type> details`, while the editor area shows; the title bar's inspector toggle is offered then, and `aria-disabled` with "Documents has no inspector" otherwise, when `layout-get` answers the part closed, its drawer too, writing nothing, so the shell hides it as any closed part and the person's layout is theirs. It goes when its tab stops being the active one | Phase 2 step 12 |
| A held view editor's placeholder | `loam-editor-held`, in a browser with no `moveBefore`, after a view editor's move back is refused: in the group its tab is in, while that tab is active, a live region saying its unsaved changes are held in its other group, and two buttons at the natural target size, **Move back**, which moves the tab to its editor, and **Save**, which saves the draft and moves the editor to its tab; only a move of its own tab frees it (the documents specification's Status, step 12's deviation 7) | Phase 2 step 12 |
| `loam-documents-section` | Main's documents list while the section shows with no tab, in the `documents` chunk: its `h1` "Documents" or "Trash"; a native search field, Type, Tag and Show pickers on the field tokens and an `All projects` checkbox (24 px in both densities); a table of title (a 24 px link by the scheme, which a press opens as a preview and a second keeps), type, project with `All projects`, updated and owner, and in the trash when it was trashed and is kept until, with a Restore button; 200 rows at a time, then Show more and `Showing N of M`; "Loading…" while it first reads; a Restore that empties its row hands focus to the next row's, else the heading; what it found said in its `role="status"` line; "No documents yet" with what New creates as buttons, and why nothing shows otherwise. Native buttons on the secondary action tokens; every title is text with `dir="auto"`. While it shows, main's landing is hidden and the title bar's inspector and panel toggles are `aria-disabled`. It does not animate but the buttons' color, none under reduced motion | Phase 2 step 11 |
| `loam-move-document` | The dialog a document's menu opens to move it to a project (D265), in a chunk of its own: a modal `<dialog>`, `color.surface.floating` and `shadow.floating` with a 1 px border (`CanvasText` under forced colors), named by its `h2`. A `combobox` field over a `violet-listbox` of projects, each with its customer under its name; the field keeps focus and points at the chosen row, which has the focus ring. Long names wrap, and the list alone scrolls. Move and Cancel; a refusal in a `role="alert"` line in the danger text, with focus back on the field. Tab stays in it, Escape closes it, and focus goes back to the row or tab, or on from it. It does not animate | D265 |
| `loam-new-menu` | The New button's menu, in the `new` chunk, loaded on its first press, with its lines in `new-lines`: a `violet-menu` laid over the button, APG's menu button pattern (Enter, Space, ArrowDown or a press opens it on its first item, ArrowUp on its last; arrows, Home, End and type-ahead move; Enter chooses; Escape closes it with focus on the button; Tab moves on), its panel `color.surface.floating` with `shadow.floating` and `radius.floating`. Items are `violet-menu-item`s with their icon, one plain list by name (D264): a type is a line with its name and icon. One with several templates or kinds, or with one kind of another name (D273), ends in `system/chevron-right` and opens a second list of them (D271), a `violet-menu` in `loam-new-kinds`, in the `new-kinds` chunk, since `violet-menu` has no submenu: Enter, Space, the right arrow, a click or a tap opens it beside the line, with focus on its first item, and the left arrow or Escape goes back to the line. Where that list has no room beside, it takes the first list's place, with `Back` first. A type whose app is not connected is a disabled item that says so on a line under its name. Names wrap. In a project, a line and `Folder` come last. Outside one, what is made in One-offs is a group of its own, `In One-offs`, then a line and `Choose a project instead`. With no template to offer, a disabled item explains when a project is required or says "No document templates available". The items' hover and pressed surfaces are mapped to contract colors, since the item's own fall back to white | Phase 2 step 11; App in phase 7 step 7 |
| `loam-modal` | An overlay's modal: a native `<dialog>` from `showModal()`, title in `h2`, a body and two buttons as text; focus on cancel when `danger`, otherwise confirm; Escape cancels, Tab wraps, focus returns to the invoker | Phase 1 step 4 |
| `loam-task-panel` | The shell's background tasks panel, in its own lazy chunk (`task-panel`, loaded on open, with `task-watcher` loaded after stage B): a modal `<dialog>` (`color.surface.floating`, `shadow.floating`, 1 px `color.border.subtle` border; `aria-busy="true"` while loading, `"Loading…"` while loading with no rows, Refresh kept focusable via `aria-disabled`) listing MCP Tasks newest first with app title, command title, starter (`startedBy`), state badge (text and `color.state.*` / `color.accent.*` surface, `Canvas`/`CanvasText` under forced colors), elapsed time, plain-text `statusMessage` (never HTML), Cancel wired to `task-cancel` while running, retained result or `HOST_LOAM_TASK_RESULT_GONE` notice once finished, and for `unreadable` an honest note claiming no outcome with a button running the command's `task_state` read. Rows reconcile by task id in place via DOM API (`moveBefore` / focus restoration on reorder, moving focus to the row when a focused action hides) so polling and reorders preserve focus; `role="status"` announces cancellations and `task_state` reads while `role="alert"` surfaces load/read errors; Escape or Close returns focus to the title bar's Tasks indicator while tasks still run, else Inbox, while programmatic replacement by a modal or palette never steals focus; opening holds toasts alongside other modals. Polls at `max(pollIntervalMs, 2 s)` with 2× backoff to 30 s while visible, pauses when hidden, and pushes a notification via `notification-push` on finishing while visible (skipping user-initiated cancellations in the panel) with a fixed body built from app, command and state (never `statusMessage`, per §11). Animates only button colors and dialog fade (`duration.fast`), reduced under `prefers-reduced-motion`. Fixtures (`TitlebarRunningTasks`, `TasksPanel`) in `packages/chrome/specimens/chrome.specimens.ts` | Mail step F8e (`#4075`) |
| `loam-builder` | Main's builder section, in the `builder` chunk, loaded when main first shows it: a `region` "Builder" with its `h1`; a `navigation` "Builder apps" holding a `form` "New app" (a native Title field, `required`, `novalidate` so an empty title is said in the section's `role="status"` line with `aria-invalid`, and Create, `type="submit"`) and the person's artifacts as buttons with their draft and publication, `aria-current="page"` on the open one; and the stage: the artifact's `h2` (focused as it opens; the `h1` takes focus as the section opens, unless focus is already in it, as New app leaves it on the title), its line of instance, artifact id (as text, for the commands that take one), revision, draft and publication, Check, Preview ("Preview again" for the running revision; "Run with my confirmation" until phase 8's Trial B), Publish (phase 8's Trial B, `aria-expanded`), which opens a `form` "Publish" of one required Changelog field (2,000 characters) and Publish version, running `app-publish` of the checked revision shown, an empty changelog said in the section's status line with `aria-invalid`, and focus back on Publish once published, "Promotion steps" (Promote until Trial B), which opens the Export tab with focus on its Promote heading, and, when the deployment has a copilot, "Ask the copilot", which opens the copilot's panel (the compact class's sheet) with focus in its message field (the shell's `actionButton` styles; Preview and Publish are `aria-disabled` with the check's summary as their description until the revision passes, and a trusted click alone runs a preview, moving Files to View, or Console when there is no view; each keeps focus as the stage is drawn again), the check's `region` with its summary and a `list` "Findings" of each refusal and warning (code and kind, message, suggestion, where; kind in text as well as a short inset stroke), and a hand-written `tablist` "Stage" (Console, View when the checked draft has a worker view, Files, Export; roving `tabindex`, arrows, Home and End) over one persistent `tabpanel`. The stage says Loading… until its first read. Console is phase 1's `loam-console` in a scoped registry, over the commands the draft exposes to the palette, refusing `event-list`; View is `loam-view-frame` on the preview's broker; Files is an `aria-pressed` file group and a focusable `pre` named by its path, read only, under a line naming "Ask the copilot" as the way to change one when there is a copilot; Export, from its own `stage-export` chunk, is a native `select` "What to export" (the draft, then each version newest first, its changelog as text; the newest version chosen until the person chooses, the draft when there is none), Download .zip (the shell's primary action) and a `region` "Promote" with its `h3` and an ordered list of promotion's four steps outside the shell. Native controls on the action and field tokens; every artifact's text is text. It does not animate but the buttons' color, none under reduced motion. Fixtures in `packages/chrome/specimens/builder.specimens.ts` | Phase 7 step 7; Export and Promote #4592; phase 8's Trial B #4993 |

## Open questions

| Question | Where it is settled |
| --- | --- |
| A focus-width id components outside the chrome can read (the font-family id exists: `font.family.body`) | A follow-up in the specification. Phase 0 has no Loam package outside the chrome that draws focus |

## History

- **2026-12-20. Project navigation.** The sidebar follows the active project, including on project home. Document templates open from that sidebar. The rail holds New app and the account menu.

- **2026-10-31. Design foundation before UI (D26).** Violet is the token
  engine; Loam's semantic layer is a Violet theme in light, dark and high
  contrast; the design document, its skill, the component checklist and a
  token-only lint come before the chrome grows past a skeleton.
- **2026-10-31. One component set (D28, D38).** The FAST-AF components are
  the shared set; they take Violet themes as custom properties with defaults
  baked in from Loam's light theme.
- **2026-11-01. Data, not a dependency (D50, revising D28).** The components
  take Loam's resolved themes from a committed export, because a foundation
  may not require another family. Specified in the phase 0 specification,
  section 2.4.
- **2026-11-01. The theme (step 2,
  [#635](https://github.com/lushly-dev/afd/pull/635)).** The tree, contract
  version 1 (127 ids), three themes with compact density, and the contrast
  floors. Light and dark start from `violet-elements`' values, with two
  raised to meet the floors: `color.text.muted` in light `#6b7280` to
  `#616775`, and `color.border.strong` from 0.35 to 0.48 alpha in light and
  0.26 to 0.37 in dark. Compact keeps every target at 24px or more. High
  contrast is new.
- **2026-11-01. This document (step 4).** Written from the theme as built.
  Decided here:
  - **The resting field border must meet 3:1.** Step 2 left
    `color.field.border` an alias of `color.border.subtle`: 1.22:1 on both
    field backgrounds in light and 1.40:1 and 1.45:1 in dark. WCAG 1.4.11
    holds the visual information needed to identify a component to 3:1
    against adjacent colors, so a faint border may stay only when something
    else identifies the field, and nothing else does here: `color.field.background` is
    `color.surface.page`, between 1.04:1 and 1.38:1 against the other
    surfaces, and `shadow.control` is a soft drop shadow (at most 0.09
    alpha in light), not an edge. So the border is
    the field's only boundary. The change, for the theme and the
    components together (landed in [#645](https://github.com/lushly-dev/afd/pull/645); see below):
    - `color.field.border` becomes an alias of `color.border.strong` on
      `loam`: `rgba(28, 26, 13, 0.48)` in light, 3.15:1 on
      `color.field.background` and 3.06:1 on
      `color.field.background.readonly`; `rgba(255, 248, 235, 0.37)` in
      dark, 3.34:1 and 3.19:1. `loam/high-contrast` overrides it with
      `color.border.subtle` (`#595959`, 7.00:1 and 6.26:1), as today.
    - `color.field.border.hover` stays one step stronger than rest:
      `rgba(28, 26, 13, 0.64)` on `loam` (5.22:1 and 4.96:1),
      `rgba(255, 248, 235, 0.52)` on `loam/dark` (5.36:1 and 4.85:1), and
      `color.border.strong` on `loam/high-contrast` (`#000000`, as today).
      `shell.color.handle.hover` keeps aliasing `color.border.strong`.
    - `color.field.border.invalid` becomes an alias of
      `color.state.danger.text`, so an invalid field is not fainter than a
      resting one: `#B42318` in light (6.51:1 and 5.70:1), `#F5C7C2` in dark
      (11.86:1 and 9.59:1), `#A30000` in high contrast, as today. Today it
      is 1.73:1 and 1.68:1 in light, 1.68:1 and 1.69:1 in dark.
    - `pairs.ts` holds `color.field.border` and `color.field.border.invalid`
      on both field backgrounds to 3:1 in every theme.
    - The field components read the field tokens. Today the eight that read
      `color.field.border.hover` (`text-field`, `text-area`, `select`,
      `combobox`, `date-picker`, `date-range-picker`, `time-picker`,
      `color-picker`) draw their resting border from
      `color.border.subtle` through `--_border-subtle`, so a theme change
      alone renders nothing new. Each must draw it from
      `color.field.border`, with the literal fallback at the new light
      value, recorded in FAST-AF's provenance.
    Ratios are measured with `theme`'s `contrastRatio` against the built
    theme, translucent colors drawn over the field background over
    `color.surface.page`.
  - **The parts' surfaces, gutters and boundaries:** bars on
    `color.surface.subtle`, side parts on `color.surface.card`, main on
    `color.surface.page`, parts abutting with a `1px` `color.border.subtle`
    line, insets from `space.layout.*`.
  - **The handle:** its 4px bar takes the place of the boundary line, with
    a 24px (`size.target.compact`) hit area.
  - **The modal backdrop:** `color.surface.page` at opacity 0.6.
  - **Motion:** tracks change at once, including the panel maximizing;
    overlays fade and never take a `transform`, as `violet-dialog` does;
    under reduced motion nothing moves.
  - **Text on hovered and pressed items:** at least `color.text.secondary`,
    because `color.text.muted` measures 4.45:1 or less on
    `color.action.secondary.hover` and 4.01:1 or less on `.pressed` in light
    (4.40:1 and 3.84:1 in dark). Step 7 adds the pairs it uses to
    `pairs.ts`.
  - **The resting handle stays below 3:1.** At rest a handle is drawn as the
    parts' boundary line, in `shell.color.handle.rest` (`color.border.subtle`,
    about 1.2:1 in light and 1.4:1 in dark), held to 3:1 only in high
    contrast. Unlike a field, which must be found before it can be used, a
    handle sits where every part boundary is, and the pointer finds it by
    the resize cursor and `shell.color.handle.hover` (3:1, held), the
    keyboard by F6 and the focus indicator with `shell.color.handle.active`
    (3:1, held). This is a judgement against WCAG 1.4.11; if an audit reads
    the boundary as the only visual information identifying the handle, the
    rest color becomes `color.border.strong`.
  - **The font family** stays the shared components' stack until the
    contract has an id for it.
- **2026-11-01. The resting field border ([#645](https://github.com/lushly-dev/afd/pull/645)).** The values
  decided by step 4 landed, for the theme and the components together.
  `color.field.border` aliases `color.border.strong` on `loam`,
  `color.field.border.hover` is `rgba(28, 26, 13, 0.64)` on `loam` and
  `rgba(255, 248, 235, 0.52)` on `loam/dark`, and
  `color.field.border.invalid` aliases `color.state.danger.text`;
  `loam/high-contrast` keeps its values by overriding the resting border with
  `color.border.subtle` and the hover border with `color.border.strong`.
  `pairs.ts` holds the resting, hover and invalid borders on both field
  backgrounds to 3:1 in every theme. The eight field components draw the
  resting border from `color.field.border` and the hover border from
  `color.field.border.hover`, through `--_field-border` and
  `--_field-border-hover` in `violetFieldTokenDefaults`, whose invalid
  fallback moved to the new light value; the color picker's hex input reads
  `color.field.border` too, and components that take `--_danger-border`
  from the field defaults follow the new invalid border (the file upload's
  invalid drop zone among them). The focus border is unchanged. Recorded in
  FAST-AF's provenance (D50).

- **2026-11-01. The chrome (step 7).** The parts, the palette and the
  handles as built. Decided here:
  - **Handles live in their parts**, positioned on the part's `1px`
    `color.border.subtle` boundary with main, so each separator is inside its
    part's landmark (axe's `region` rule), and a part's width includes its
    boundary.
  - **The single-pointer alternative (WCAG 2.5.7)** is a click on the handle
    without dragging: it steps through the minimum, default and maximum
    sizes, cycling.
  - **Quiet buttons** in bars and part headers: transparent at rest,
    `color.action.secondary.hover` and `.pressed` with `color.text.primary`,
    and the selected-control background and foreground when pressed. Keep
    toggle buttons free of edge marks. `pairs.ts` now holds primary and secondary text on the
    hover and pressed colors, and danger text on the floating surface.
  - **The palette's active row.** `violet-option` reads the contract
    `color.surface.subtle` token directly (#659); the palette no longer
    maps the old non-contract property. Under forced colors the palette marks
    the active option and colors its text `HighlightText`, because the
    option turns forced-color adjustment off.
  - **A maximized panel** collapses main's track to zero and makes main
    `inert`; main stays in the tree.
  - **No flash at boot.** The shell renders its parts only after the first
    `appearance-get`, so the theme is on the document before anything paints.
- **2026-11-02. Native apps (phase 1 step 4).** `loam-mount`, `loam-list`,
  `loam-part-header`, `loam-app-entry`, `loam-status-action`, `loam-toast-region`,
  `loam-toast` and `loam-modal` join the chrome behind a dynamic import, with no
  new token. The contract stays version 1.
- **2026-11-02. Sandboxed views (phase 1 step 5).** `loam-view-frame` joins the chrome in a chunk
  of its own, with no new token. A view reads the contract's component ids through `dev.loam/tokens`,
  and shell ids stay the shell's. The contract stays version 1.
- **2026-11-02. The console (phase 1 step 6).** `loam-console`, from `@lushly-dev/loam-console`, under
  the checklist, with its fixtures in `apps.specimens.ts`. Decided:
  - The adapters' classes map to tokens: `afd-status-success`, `-failure` and `-warning` to
    `color.state.*.text`; `-info` to `color.text.secondary`, since the contract has no `color.state.info`,
    and `-muted` to `color.text.muted`; `afd-bold` to `weight.semibold`. So a failure has weight as well
    as color, and forced colors keep the weight.
  - A field's error is its supporting text, prefixed "Error:", in `color.state.danger.text`, so it does
    not rest on color. It goes when the person changes the field.
  - `violet-select`'s list opens under its trigger with `position: absolute`, because its `position: fixed`
    from viewport coordinates lands in the wrong place inside the mount's `contain: content`.
- **2026-11-09. New and the documents section (phase 2 step 11).** `loam-tree`, `loam-documents-sidebar`,
  `loam-documents-section` and `loam-new-menu` join the chrome, under the checklist, with their fixtures in
  `documents.specimens.ts`, and no new token. Decided:
  - The New button is text with no icon, in first paint; its menu is `violet-menu`, laid over the button so its
    panel opens from it. Enter, Space and ArrowDown open the menu on its first item, ArrowUp on its last, as
    APG's menu button has it.
  - The documents section's fields and buttons are native, on the field and action tokens, as the palette's
    field is: `violet-text-field` and `violet-button` would have added about 16 KB to the `documents` chunk
    for nothing it shows.
  - With no tab, the editor area hides, region and heading, so main holds one `h1` and one region named
    "Documents".
  - A row's actions in the tree follow a tab's: a pointer's button out of the accessibility tree, and
    Shift+F10 on the row.
- **2026-11-07. The editor area (phase 2 step 10).** `loam-editor-area`, `loam-editor-group` and
  `loam-editor-frame` join the chrome in the `editor` chunk, under the checklist, with their fixtures in
  `editor.specimens.ts`, and no new token. Decided:
  - The tab strip is hand-written, since `violet-tabs` pairs a fixed trigger with its panel and a tab here
    closes. A tab's close and menu buttons are for the pointer, `aria-hidden` and out of the Tab order: axe
    refuses a named button inside a `tablist` (`aria-required-children`), measured before building it, so
    the keyboard reaches both actions on the tab itself, Delete and Shift+F10, which `aria-keyshortcuts`
    names.
  - A single group shares the top row with the project switcher and pane controls when at least
    `shell.size.main.min` remains free. Narrow layouts and split groups keep a separate tab row.
    The strip scrolls horizontally to reveal the selected tab and its actions.
  - The selected tab has a page-colored background, a short underline and `aria-selected`.
    Previews use italics and `(preview)` in the name. An unsaved tab has a dot and `, unsaved`
    in its name. A mouse reveals inactive actions on hover or keyboard focus. Touch keeps them visible.
  - The area's region is named "Documents", not by its heading: the heading is the document's title, which
    an editor may show too, and two landmarks of one name fail `landmark-unique`. An editor's mount is no
    landmark of its own: its tab panel names it.
- **2026-11-09. The second type (phase 2 step 13).** `checklist`'s editor, an app's sandboxed view page
  (`apps/checklist/src/editor.ts`, its styles in `editor-styles.ts` under `lint:tokens`), joins no chrome list
  and adds no token; the contract stays version 1. Its axe runs inside its frame in each theme, density and
  forced colors are in `web/test/browser/documents/checklist.test.ts`. Decided:
  - A view's focus ring is `size.space.xs` of `color.focus.ring`, `Highlight` under forced colors, since
    `shell.size.focus` is the shell's and `dev.loam/tokens` does not carry it; in high contrast it stays 2 px
    where the shell's is 3.
  - A view sets its `color-scheme` from the host context's `theme`, so the browser's own parts of a control
    follow the shell's theme rather than the system's.
  - An item is a `button` with `role="checkbox"` and `aria-checked`, its box drawn on the field tokens and,
    ticked, the primary action's: a native checkbox's box is drawn in the browser's colors, not a token's.
    Done is a tick and a line through its text, never color alone.

- **2026-11-12. Brief before writing markup (Component Briefs, step C5).** An agent writing Loam markup
  with `violet-*` components calls `components-brief` first, from the repository's Umbel server
  ([Briefs on the shared components](#briefs-on-the-shared-components)); this document wins where the brief
  and Loam's rules differ.

- **2026-11-17. AFD's theme, Refined (D159, [#1430](https://github.com/lushly-dev/afd/issues/1430)).** The
  theme's values were the palette the components were first drawn in, Lushly's (oat, tomato, sage,
  Montserrat). They become AFD's own, Refined, from the AFD site's design system, approved by the owner on
  the site's review pages: ink on paper, mint for what is chosen, blue focus, fields toward the base with an
  inner cut, a soft mint on a selected checkbox, switch or radio, greyed tints behind messages, rounding on
  buttons and fields (4, 8 and 12px), and Inter, Space Grotesk for headings and IBM Plex Mono, which Loam
  ships. The structure of D28 and D50 stands: one component set, many design systems, the built-in default
  AFD's and shared with Loam. Lushly carries its look as its own theme set
  ([lushly#2468](https://github.com/lushly-dev/lushly/issues/2468)); the old values are in this
  repository's history at `599be245`. One departure from the approved set, for the floors: dark
  `color.border.strong` is stone-450 (`#939c95`, added between stone-400 and stone-500), not sage-500
  (2.70:1 on the subtle surface), so a read-only field's line keeps 3.54:1 there. A read-only field draws
  its line in `color.border.strong` and its placeholder in `color.text.secondary`, in the components. Four
  values the approved set had carried over from Lushly's palette are corrected: high contrast's
  `color.surface.pressed` (`#E7E4D8` to grey `#E6E6E6`), `color.state.danger.foreground` (`#B42318` to
  `#A30000`) and `color.state.success.foreground` (`#245C36` to `#0B5A1E`), and dark's
  `color.state.success.foreground` (light's mint ink, which does not show on dark, to mint).

- **2026-11-23. Refined in the console and the apps ([#1485](https://github.com/lushly-dev/afd/issues/1485),
  [#1486](https://github.com/lushly-dev/afd/issues/1486)).** What was still drawn the old way after D159:
  - **Cards have no drawn edge; messages draw only their state border.** The console's notice and output, hello's and tally's `x-card`
    and notes' embed picker are `color.surface.card` with `shadow.card` and `radius.lg`, as `violet-card` is,
    with a transparent 1px border. The console's failure and notes' conflict are their state tint with
    `color.state.*.border`, as `violet-alert` is: transparent in light and dark, and in high contrast, where
    the tint is the page's white, their only edge. Forced colors paints each border `CanvasText`, since it
    drops `box-shadow`.
  - **A view's own field and button are drawn as the components draw them.** Checklist's editor and hello's
    page keep native controls, on tokens: the field a well (`color.field.background`, a `color.border.subtle`
    hairline, `shadow.well`, and the 3:1 `color.field.border` as an inset top line, hover's
    `color.field.border.hover`, focus and invalid as the border), the filled button a key
    (`color.action.primary.*` raised by `shadow.control`, flat while pressed, `weight.medium`), `radius.md`
    and the components' inline padding for both; `ButtonText` borders under forced colors. The focus ring's
    width is `size.focus-ring-width` (2 px, as `size.space.xs` was). A view bundles no `violet-*` element for
    one field.
  - **A view's frame gets the shell's faces.** The shell sends the `@font-face` rules its own style sheets
    hold, each file read once from its own origin and written as a `data:` URL, in `styles.css.fonts`; the
    frame's policy gains `font-src data:` and nothing else (D62, amended). Chosen over an app pack carrying the files,
    which would put 154 KB of base64 in every view page, need every app rebuilt when the theme's faces
    change, and still need the same policy; and over URLs on the sandbox origin, which would need each
    host (web, hosted, desktop) to serve fonts there with CORS to an opaque origin. No byte is added to
    first paint or to `fontsBytes`; the view chunk grows by the reader.

- **2026-11-23. Cerulean 235° for selection, focus and accent (D172).** Selection (`color.surface.selected`,
  `color.control.selected.*`), `color.focus.ring` (and `color.field.border.focus` /
  `shell.color.handle.active`), `color.accent.*` and light's primary-button hover/pressed tints move off
  mint/green (selection, dark focus, light primary hover/pressed) and blue (light focus, accent) onto a
  unified OKLCH 235° cerulean ramp (`ref.color.cerulean.*`), anchored to `#28769e` (light focus) and
  `#3d92bf` (dark focus, saturation-balanced to light). Primary buttons keep Refined's ink/paper fills,
  `color.state.success.*` keeps mint/green so selection and focus no longer share a hue with semantic
  success, and high contrast stays unchanged. Because `color.accent.background` shares `#dfecf4` (light) and
  `#162832` (dark) with `color.surface.selected`, an accent badge placed on a selected row relies on its
  text contrast (`#1b5f80` 5.82:1 light, `#a1d4f3` 9.56:1 dark) rather than a distinct pill fill.
- **2026-11-24. The `violet-` prefix (#1786).** Contract version 2: every
  property moves to `--violet-<id>` with the same ids, the rule shared with
  Violet's runtime and exporter ([the `violet-` prefix](#the-violet-prefix)).
- **2026-11-24. Scales two-stage ramps and purpose-named tokens (#1111, #2197).**
  Contract version 3 (126 ids: 104 component, 22 shell), component export version 2,
  and `violet-elements` interface version 5 (96 ids). Added Stage 1 `ref.space.*`,
  `ref.radius.*`, `ref.target.*` and `ref.type.*` ramps plus ten inherited Violet
  constraints (nine `ramp` rules including `pairWith` and the four shell bars, plus
  `no-positional-names`) enforced by `theme:check`; retired 16 positional ladder ids,
  added `space.inline.hairline` (`2px`), and renamed 25 semantic ids (`type.*`,
  `radius.*`, `space.*`) to purpose names across Loam, `violet-elements` and repo
  consumers.
- **2026-11-24. Checklist's ticked box and app headings ([#2378](https://github.com/lushly-dev/afd/issues/2378),
  [#2379](https://github.com/lushly-dev/afd/issues/2379)).** Checklist's ticked
  `.box` reads `color.control.selected.{background,border,foreground}` (matching
  `violet-checkbox`, under D172's cerulean selection tokens in light and dark and
  neutral grey/black in high contrast, keeping `SelectedItem`/`SelectedItemText`
  under forced colors), and Hello's (`elements.ts`, `pages/main.html`) and
  Checklist's (`editor-styles.ts`) `h1` headings read `font.family.heading`
  (Space Grotesk).
