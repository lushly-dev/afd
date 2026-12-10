---
"@lushly-dev/fast-element": patch
---

Extracted the SSR hydration stage setup out of `html-binding-directive`, `render`, and `repeat` into an internal `hydration-stage` module so client-only bundles can tree-shake hydration marker and range scanning code while preserving full compatibility with custom `HydratableView` implementations.
