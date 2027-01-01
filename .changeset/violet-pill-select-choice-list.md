---
"@lushly-dev/violet-elements": minor
---

`violet-data-grid-pill-select` can edit a grid cell as a list of choices (#6155). Both options are off by default:

- **`open-on-focus`** opens the list as the edit starts. Choosing the current option again then ends the edit, if the editor sets `data-commit-on-change="true"`, and one Escape cancels it. The open list covers a column's `editorHint`.
- **`no-search`** leaves out the search box for a short list. The list opens with focus on the current option, and typing a letter moves to the next option that starts with it.

`show()` and `hide()` open and close the list from code.

The list now opens in the top layer, so a grid's scroll area no longer clips it and a sticky header or pinned column no longer covers it. It closes when its pill scrolls out of view. A check marks the current option, and options use the grid's font. Remove any `z-index` raised on the cell and any `::part(panel)` rule that positioned the list.
