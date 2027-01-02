---
"@lushly-dev/violet-elements": minor
---

Decide editing for each row in `violet-data-grid`, and turn its fill controls off (#6576).

- A column can have `editableFor`, a function of the row's data. It returns whether that cell can be edited, or `{ editable: false, reason }`. The grid then does not edit, paste into or fill the cell. The reason is in the cell's tooltip and description, and shows when someone tries to edit it. A checkbox locked this way stays focusable, so the keyboard and touch can reach the reason too.
- `noFill` removes the fill handle and the Fill down and Fill right buttons. `fillSelection()` still works.
- `resolveCellEditability(column, rowData)` is exported, so an application's own commands, such as clear or undo, can refuse the same cells.
- `violet-checkbox` passes its `aria-disabled` to the checkbox inside it and draws it as disabled. It does not stop a toggle: the application does.
