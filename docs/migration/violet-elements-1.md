# Migrating Violet Elements from preview to 1.0

## Overview

These six changes to [@lushly-dev/violet-elements](https://github.com/lushly-dev/afd/issues/5130)
are planned for 1.0. The preview still needs compatibility verification.
Treat the 1.0 examples as migration targets until the corresponding work ships.

## Consumer upgrade order

1. Check the preview version pinned by each app and component wrapper. Verify
   the published preview contains both spellings for swatch sizes, the five
   density controls and the theme aliases before relying on overlap.
2. Migrate styles and sizing on that preview. Test form submission, expansion
   and overlay listeners with the existing API as a baseline.
3. When 1.0 ships, upgrade wrappers and consumers together with their event
   and value bindings. Retest keyboard, pointer and programmatic changes.

## Composite state and tree expansion [#4977](https://github.com/lushly-dev/afd/issues/4977)

### Changed behavior

Tree expansion will report branch identity separately from selection.

### Migration steps

Update both listeners and synthetic `expanded-change` events. Read the branch
from `event.detail.itemValue` in place of `event.detail.value`. Keep `itemId`
and `expanded`. Selection stays on `tree.value` and expansion on the tree
item's `expanded` property. Test expansion without changing selection.

The grid and its six cell editors, Gantt, file explorer and tree expansion
will adopt `component-state@1`. Check each widget's final state declaration
before binding. A grid-bound editor may leave the grid in charge of state.
Avoid writing the same change through both the editor and the grid.

## Overlay lifecycle events [#4979](https://github.com/lushly-dev/afd/issues/4979)

### Changed behavior

Seven overlays will announce lifecycle changes through `toggle`.

### Migration steps

For dialog, confirm-dialog, popover, menu, teaching-tip, toast and snackbar,
move listeners and their cleanup together. Keep `open-change` on combobox,
select, date-picker, date-range-picker and color-picker.

```ts
// Before
dialog.addEventListener('open-change', onOpenChange)

// After
dialog.addEventListener('toggle', onOpenChange)
```

Update wrapper event maps and test open and close notifications. The final
event payload is pending. Verify handlers that read the reason or open state
before reusing them unchanged.

## Combobox text and submitted value [#4980](https://github.com/lushly-dev/afd/issues/4980)

### Changed behavior

Today `const key = box.selectedOptionValue` reads the chosen value and
`const text = box.value` reads typed text. In 1.0 the submitted value will move to `value`.

### Migration steps

In 1.0 use `const key = box.value`
for submission. Bind search text separately. The proposed spelling
`const text = box.inputValue` awaits confirmation. Test a choice whose label
differs from its key and typing without selecting an option.

## Color swatch sizes [#5312](https://github.com/lushly-dev/afd/issues/5312)

### Changed behavior

The swatch will drop three legacy size aliases.

### Migration steps

Wait for [the compatibility repair](https://github.com/lushly-dev/afd/issues/5311)
in a published preview. Update markup, property writes and
`VioletColorSwatchSize` values together. Change `swatch.size = 'compact'` to
`swatch.size = 'sm'`, `natural` to `md` and `comfortable` to `lg`. The default
remains `md`. The swatch keeps its `size` property.

## Density on five controls [#5315](https://github.com/lushly-dev/afd/issues/5315)

### Changed behavior

Date-picker, time-picker, date-range-picker, file-upload and color-picker
will drop their legacy sizing aliases.

### Migration steps

Rename the `size` attribute and property to `density` and the corresponding
`*Size` types to `*Density`. For example, replace
`const size: VioletDatePickerSize = 'compact'` and `picker.size = size` with
`const density: VioletDatePickerDensity = 'compact'` and `picker.density = density`.
Keep the values `compact`, `natural` and `comfortable`. Where both attributes
exist, keep the explicit density. Leave discrete sizes and padding alone.

## Theme property aliases [#2450](https://github.com/lushly-dev/afd/issues/2450)

### Changed behavior

The generated theme will stop defining unprefixed aliases.

### Migration steps

Verify the published theme contains the unprefixed alias block before its
removal. Change `background: var(--color-surface-page)` to
`background: var(--violet-color-surface-page)`. Check overrides and fallbacks
against the generated theme. Only rename properties from that alias block.

In the AFD checkout, run `node scripts/codemods/violet-prefix.mjs --check`
to preview the changes. Omit `--check` to apply them and review the diff.
Other repositories need to adapt the [codemod](../../scripts/codemods/violet-prefix.mjs)
to their file layout and token sources.

## Codemods and completion

The `violet-prefix.mjs` codemod covers theme aliases. Tooling for the other
five changes is pending. Scope automated edits to the affected components. Global replacements of
`size` or `open-change` would break unrelated controls. Each implementation PR must finish its
section, confirm the shipped deprecation version and date (or absence) and
link a scoped codemod or lint rule for mechanical edits or explain why neither
fits. The last PR checks all examples, tools and consumer migrations together.
