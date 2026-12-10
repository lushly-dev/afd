---
"lushly-botcore": patch
---

### Changed

- **`botcore-factory` carry anchors** now record the validated base commit (`anchor.base`) and pass `BOTCORE_CARRY_BASE` in the `revalidate` machine step's environment so `pnpm verify --carry-from` can compare base-only files (such as `architecture.json` lanes) inside a Loam OS machine where an earlier folded `priorHead` is not bundled (#4880).
