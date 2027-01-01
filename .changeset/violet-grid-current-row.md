---
"@lushly-dev/violet-elements": minor
---

Mark the row an application is working with, color rows by state and announce read-only cells in `violet-data-grid` (#6154).

- `currentRowId` gives one row `aria-current`, a 2px line and a "Current row" description when focus arrives in it. `currentRowLabel` replaces the words.
- `--violet-data-grid-row-hover-background`, `--violet-data-grid-row-selected-background`, `--violet-data-grid-row-current-background` and `--violet-data-grid-row-current-line` color rows. Without them rows look as they did.
- `announceReadonly` puts `aria-readonly` on cells that cannot be edited, in cell focus mode.
- `resolveCellEditability(column, rowData)` is exported and says whether a cell can be edited.

The select-all checkbox now also shows a partial selection when rows are added to a fully selected grid.
