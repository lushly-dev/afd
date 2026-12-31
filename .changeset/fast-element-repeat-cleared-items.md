---
"@lushly-dev/fast-element": patch
---

Fix `repeat` so changes to the previous array no longer prevent new rows from rendering after the binding becomes `null` or `undefined` (#5733).
