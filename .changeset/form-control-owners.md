---
"@lushly-dev/afd-view-state": patch
---

Keep radio and checkbox groups in separate forms independent when `bindControls` scans a shared container. The first bound group keeps its name, and same-name controls from other forms are skipped as duplicates, including controls added later.
