---
"@lushly-dev/violet-elements": patch
---

`violet-data-grid` draws the active cell's ring inside the cell, so a sticky header, a pinned column or the edge of the scroll area no longer hides part of it. The ring is now one opaque color, `--violet-color-focus-ring`, for pointer, keyboard and editing. `--violet-data-grid-active-cell-ring` still overrides it for pointer and editing (#6510).
