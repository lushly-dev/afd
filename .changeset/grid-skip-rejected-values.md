---
"@lushly-dev/violet-elements": patch
---

When a column's `parse` throws, `violet-data-grid` skips that cell and keeps the other changes in a paste or numeric fill. A rejected checkbox toggle leaves the checkbox unchanged and emits no `cell-change` (#5693).
