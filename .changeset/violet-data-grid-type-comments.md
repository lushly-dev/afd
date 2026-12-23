---
"@lushly-dev/violet-elements": patch
---

`violet-data-grid`'s types now say what editing, `render` and filtering need, and its record says it for `focus-mode` and `show-filter` (#5597). A column's `editable` opens an editor only with `focus-mode="cell"`. `serialize`, local sorting and the editor take what `render` returned before `value`, unless it is `null` or `undefined`. `show-filter` draws the field and emits `filter-change`, and the application filters the rows. A column's `filterable` has never had an effect and is marked deprecated. Nothing behaves differently.
