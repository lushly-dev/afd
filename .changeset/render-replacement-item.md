---
"@lushly-dev/fast-element": patch
---

Fix `render()` so replacing an item updates the existing view when the template stays the same. Hydrated child bindings can now read `parent` and `parentContext` on first bind.
