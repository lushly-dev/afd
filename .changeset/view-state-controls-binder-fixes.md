---
"@lushly-dev/afd-view-state": patch
---

Fix three bugs in the Controls DOM binder (`bindControl` and `bindControls`): respect `choices.valueAttribute` even when option elements expose a `value` property (and stop falling back to an unrelated `value` attribute when only `valueProperty` is set), keep `bindControls` in sync with `ControlStore` disconnect pruning so controls detached, pruned by a registry read, and re-attached before `MutationObserver` runs are re-bound, and read whitespace-only strings on custom `number` controls as `""` instead of `0` (#6220).
