# Authoring Violet elements

What an author of a `violet-*` element needs that the code does not show: the FAST traps,
the data grid's lessons, how to choose tokens, and what the story performance baselines are.
It keeps the FAST-AF material Lushly's `build-fast-af-components` skill carried until its
review moved it here ([lushly-dev/lushly#2130](https://github.com/lushly-dev/lushly/pull/2130),
[#1085](https://github.com/lushly-dev/afd/issues/1085)). Rules a check already enforces are
in the [README](./README.md) and are not repeated: how an element is split into a class and a
define module, the attribute taxonomy, the token interface and the component pack.

## FAST authoring traps

These hold for `@lushly-dev/fast-element` 3.1.4-preview.

- **Event bindings cancel the event.** A binding such as `@keydown="${(x, c) => x.onKey(c.event)}"`
  calls `preventDefault()` unless the handler returns `true`
  (`HTMLBindingDirective.handleEvent` in
  [html-binding-directive.ts](../element/packages/fast-element/src/templating/html-binding-directive.ts)).
  A keydown handler that returns nothing swallows typing and Tab, so return `true` for every
  key it does not handle.
- **Template whitespace is content.** The whitespace between tags in an `html` template becomes
  text nodes, which a `display: grid` or `flex` parent lays out as anonymous items. Keep content
  that must sit flush on one line: ``html`<div class="value">${(x) => x.text}</div>` ``.
- **Nested `repeat()` loses its type.** `repeat<TSource, TArray, TParent>()` cannot infer the
  inner `TSource` of a nested repeat. Declare the inner template as a `const` with explicit
  generics, or flatten the data into one array of discriminated items.
- **Changed callbacks run before connection.** A `fooChanged()` callback can run while the
  element is being constructed or upgraded. Guard work that needs the DOM with
  `this.$fastController.isConnected`, and keep the constructor to field set-up and
  `attachInternals()`: no querying, measuring or mutating the DOM there.
- **`@attr` reflects primitives only.** Strings, numbers and booleans that belong in HTML are
  `@attr`; arrays, objects and internal reactive state are `@observable`. A rich value is never
  serialized into an attribute.
- **Bind custom elements by property.** Pass data to a child element with `:prop="${...}"`, a
  boolean attribute with `?disabled="${...}"`; don't synchronize the DOM imperatively.
- **Prefer the platform.** Host state through `ElementInternals.states` and `:state(...)`, form
  participation through `setFormValue()`, floating UI through the Popover API and CSS anchor
  positioning, component layout through container queries, and variants through host
  attributes rather than toggled classes. Expose each stylable internal with `part`, and render
  no empty wrapper for content that is absent. The targets are current evergreen browsers; add
  no fallback for older ones unless a task asks for it.
- **Document for the manifest while authoring.** Write `@summary`, `@slot`, `@csspart`,
  `@cssprop` and event docs as the API is written, then run `pnpm cem:analyze`. The component pack
  and agents read the generated `custom-elements.json`, and no check enforces the tags.
- **axe is a detector, not the standard.** HTML, ARIA and WCAG are. Fix real defects, and don't
  make a correct component less standard to silence axe. Accept a spec-valid false positive only
  as the narrowest exception (one rule, one target) in the story's `parameters.a11y`, with its
  standards basis written beside it.
- **Data down, events up.** An element takes data through properties and attributes and emits
  intent through `$emit()`. Fetching, domain rules and command calls belong to the product
  that hosts it, which is why this package depends on no product.

## Data grid lessons

`violet-data-grid` is the package's most interaction-heavy element, and these are the lessons it
cost. The code that embodies each is named so a change can be checked against it.

- **Don't trust `event.target` for the cell.** Shadow DOM, table composition and retargeting can
  report the host or a wrapper as `event.target` instead of the cell under the pointer. The grid
  resolves a click from the point first (`shadowRoot.elementFromPoint` in
  `locationFromPointerEventLike`), a pointerdown from `event.composedPath()` (`eventPathElements`
  in `src/data-grid/violet-data-grid-events.ts`), and falls back to the cell nearest the pointer's
  coordinates (`nearestLocationForPoint` in `src/data-grid/violet-data-grid-geometry.ts`), which
  fill drags use too.
- **Give each spreadsheet behaviour its own state.** The active cell, range selection, fill,
  editing, clipboard, resizing and roving focus each have a module and a state model of their
  own (`violet-data-grid-selection.ts`, `-fill.ts`, `-editing.ts`, `-clipboard.ts`,
  `-resize.ts`, `-roving-focus.ts`); none is inferred from the shape of the DOM.
- **Keep the read-state content in flow under an editor.** A cell in edit mode keeps a hidden
  copy of its read-state content (`.cell-sizing-content`, `aria-hidden`, `visibility: hidden`)
  and lays the editor over it. Without it, entering edit mode re-teaches an auto-sized column
  its width and the column jitters.
- **Test the editor hand-off, not only edit entry.** A grid that enters edit mode but loses focus
  before the editor's shadow root takes it is still broken. Check both paths on a mounted grid.
  `violet-data-grid.spec.ts` enters edit mode with a real double click in one test ("opens an
  ordinary editable cell with a real double click"); most of that file opens editors with a
  synthetic `dblclick`. In `violet-data-grid-rich-editors.spec.ts`, the "hands focus straight to
  the editor" tests enter edit mode on each picker by F2 and by a real double click, then assert,
  before any further input, that the picker is the grid's focused element and its trigger has
  focus. A click on a picker cell already opens its editor, so a person's second press lands on
  the trigger; the "second press lands on it" tests send the two presses one at a time with the
  `mouseButton` command (`test/mouse-button.ts`) and a frame between them, and assert that the
  panel stays closed.
- **Bind a first-class cell widget directly.** When a checkbox, pill select or similar control
  is a widget of the cell, listen on that widget rather than inferring intent from a retargeted
  click on the grid; delegated matching through shadow roots is brittle. `[data-cell-widget]`
  marks a custom widget (`customCellWidgetSelector` in `violet-data-grid-targets.ts`).
- **Prove pointer-routed behaviour in the browser suite.** Double-click edit entry (a click
  with a `detail` of 2 or more, or a second click on the same cell within 350 ms, in
  `violet-data-grid-cell-keyboard.ts`), focus handed into a shadow-root editor and retargeted
  events need real pointer routing. Stories cover breadth; these behaviours are proven on a
  mounted grid with real pointer input by the Vitest browser specs
  (`pnpm -F @lushly-dev/violet-elements test:browser`): `violet-data-grid.spec.ts` ("opens an
  ordinary editable cell with a real double click"), `violet-data-grid-rich-editors.spec.ts` (the
  "hands focus straight to the editor" tests), `violet-data-grid-fill-pointer.spec.ts` and
  `violet-data-grid-held-press.spec.ts` (a double click on a text cell and a single click on a
  select cell, each held across a redraw, which an instant click usually misses because it releases
  before the next frame).
  `violet-data-grid-pointer.spec.ts` tests only the pointer-session helpers, without a grid.
- **Keep the default story neutral.** A component's first story is the human demo: it does not
  change itself on load. Regression-heavy scenarios get stories of their own.

No longer true: the phased plan the skill gave for a first grid (sorting, filtering, selection
and sticky headers first; virtualization, grouping, export and clipboard later). The grid has
since shipped virtualization on TanStack Virtual core, clipboard, fill and resizing, so the
plan describes history, not work to do.

## Choosing tokens

The [token interface](./README.md#the-token-interface) lists every token a component may read
(96 in version 5). These are the rules for choosing among them; a token not in the interface
does not exist: a theme never sets it, so a declaration that reads it falls back silently, or,
with no fallback, is invalid and the property takes its inherited or initial value.

- **Surfaces step from quiet to specific.** The page takes `color.surface.page`; a nested
  container steps to `color.surface.card` or `color.surface.subtle` only when it needs
  separation. A raised or interactive child does not share its container's surface.
  Floating layers take `color.surface.floating` with `shadow.floating`; choose the shadow and
  the surface together, since a shadow on the container's own surface still reads flat.
  Resting cards take `shadow.card`, controls `shadow.control` and insets `shadow.well`;
  stacking comes from the `z-index.*` family: modal and blocking layers take `z-index.modal`,
  above `overlay` and `popover`, and only `z-index.toast` sits higher.
- **Text pairs by role.** Primary content takes `color.text.primary`; labels, metadata and helper
  text take `color.text.secondary` or `color.text.muted`. Text on a strong action takes that
  action's own text token (`color.action.primary.text`), not a general text colour. Placeholders
  take `color.field.placeholder`, never primary text at lowered opacity. The interface has no
  disabled token: an unavailable control fades its text, icons and marks with
  `disabledContentStyles` (`src/shared/disabled-styles.ts`), never its focus ring, popup or
  supporting text, nor a heading or title beside it.
- **Borders are quiet by default.** Boundaries take `color.border.subtle`; emphasis and selection
  take `color.border.strong` or the state's border (`color.control.selected.border`,
  `color.field.border.invalid`). Dividers in dense layouts are quieter than container borders.
  Forced colours drop the invalid colour, so `invalidStyles` (`src/shared/invalid-styles.ts`)
  breaks the edge of an invalid field; name the part that draws a new field's border there.
  Focus comes from `color.focus.ring` and `size.focus-ring.width`, never from a repurposed border.
- **States come from the shared families first.** Hover and pressed take the family's tokens
  (`color.action.*.hover`, `.pressed`, `color.surface.pressed`) and read as related to the
  resting state; selection (`color.surface.selected`, `color.control.selected.*`) reads as a
  state, not a stronger hover. A component-local state alias is a last resort.
- **Brand is concentrated.** Brand colour goes on meaningful actions and highlights
  (`color.action.primary.*`, `color.accent.*`, `color.surface.highlight`), not on structural
  surfaces.
- **Spacing is by axis and purpose.** `space.inline.*` and `space.stack.*` (`tight`, `group`)
  space controls and groups; `space.layout.page` and `.panel` pad regions. The skill's inset
  tokens and its `sm`/`md` steps do not exist here: version 5 renamed the positional ids to
  purpose names ([Migrating to interface version 5](./README.md#migrating-to-interface-version-5)).
  Fix a layout that feels off by choosing a different token, not by adding a one-off.
- **Tune a family in its lab.** When a change touches a shared token family, check it in the
  matching lab story in `src/foundations/violet-foundations.stories.ts` (`DensityLab`,
  `SpacingLab`, `SurfaceLab`, `ElevationLab` and the others) before judging it through one
  component.

### Density

Density has three separate axes; one attribute does not encode them all.

- **Target size** is the control's hit area: `size.target.compact`, `natural` (the authored
  default, not a midpoint) and `comfortable`. Controls take it from the pointer: the shared
  defaults in `src/theme/violet-token-defaults.ts` use natural, and comfortable under
  `(any-pointer: coarse)`; a host overrides it with `--violet-target-size`. Only
  `violet-data-grid` and `violet-gantt` take a `density` attribute (`compact`, `natural`,
  `comfortable`; the attribute taxonomy defines it).
- **Spacing rhythm** is the space between controls and groups, chosen with the spacing tokens;
  a compact target does not imply the tightest spacing.
- **Context** (data-dense, standard application, reading) composes the two. A data-dense
  surface starts compact with tight spacing, ordinary application UI starts natural, and a
  touch-led or message-led one considers comfortable with group spacing.

A comfortable target can keep natural's type size, and a compact one may reduce it slightly and
deliberately. A binary control can draw a smaller box inside a larger target, so its hit area and
visible box are not assumed to match.

### Component aliases

A local alias (`--_grid-row-bg`) exists only for a stable need of one component, and aliases a
semantic token by default; a private alias read without a fallback must be defined, which
`src/theme/violet-private-properties.spec.ts` checks. Themes change by substituting token values,
never by branching templates. No longer true: the skill's three tiers named foundation tokens
such as `color.brand.primary` and `space.2`; this package reads only the semantic interface and
leaves foundations to the theme that supplies it.

## Story performance baselines

[`story-performance-baselines.jsonc`](./story-performance-baselines.jsonc) is a record, not a
gate. It holds one record, `foundations-violet-foundations--reference-kit-lab`, captured on
2026-03-19 by upstream Fastbot's `fastaf_record_story_baseline` from a built Storybook at
1440 × 1024: three runs, with medians of 120 ms first contentful paint, 60.6 ms
DOMContentLoaded and 333 elements, and no budgets set.

What the skill said about it is no longer true here:

- Fastbot and Storybook were not imported, so `fastaf_profile_story`,
  `fastaf_record_story_baseline` and `fastaf_validate_story_performance` do not exist in AFD.
- Specimen's `profile()` and `recordBaseline()` replace them and read this file's shape
  ([Specimen's README](../../../specimen/README.md#profile)), but `specimen.config.json` names no
  `profile.baselines`, so nothing compares a run against it.
- The record's id names no current story. The `ReferenceKitLab` story in
  `src/foundations/violet-foundations.stories.ts` now sits under the title `Foundations/Overview`,
  so its id is `foundations-overview--reference-kit-lab`. Were `profile.baselines` named, a plain
  `profile()` would fail, naming the record as one that names no current entry, and a run with an
  id or filter would list it in `orphanedBaselines`. Reviving it means recording a new baseline
  against the current id (`specimen baseline foundations-overview--reference-kit-lab`).

The method still holds for whoever revives it: Specimen profiles its own built bundle, so its
numbers are already baseline-quality; compare medians across runs, keep the set small (the reference kit lab,
`violet-data-grid`, one form-heavy story and one action-heavy story), and do not record a
baseline from a run with console errors. Profile before and after a change to the runtime in
`packages/element`, to a complex element such as the grid, or to a token family that changes
layout. For a Chrome performance trace beyond Specimen's summary, Botcore's `cdp_trace_capture`,
`cdp_trace_summary` and `cdp_trace_query` commands record and query one.
