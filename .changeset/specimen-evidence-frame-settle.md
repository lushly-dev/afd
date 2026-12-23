---
"@lushly-dev/specimen": patch
---

Wait two animation frames (after yielding one microtask turn) in `person()` and `script()` from `@lushly-dev/specimen/evidence` when `requestAnimationFrame` is present and no `__specimenState` recorder is installed, so State stories whose components draw asynchronously pass under `specimen run`, `specimen page-check`, and Storybook just as they do in contract runs (#5637).
