---
"@lushly-dev/specimen": minor
"@lushly-dev/specimen-afd": minor
---

Pattern coverage (`patterns@1`) now marks `complete: false` and sets `reason` when an explicit `pattern` filter matches no implementations, while leaving components with no applicable patterns complete when no `pattern` filter is given (#6774).
