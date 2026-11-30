---
"afd-rust": minor
---

### Changed

- **`afd::CONTRACT_VERSION` is now `"1.0"`**: the AFD contract's core is declared 1.0 ([#1926](https://github.com/lushly-dev/afd/issues/1926)). `afd-help` returns it as `contractVersion`, and the `server` feature advertises it as `version` in `_meta["dev.afd/contract"]`. It reads `"1.0"` where it read `"1.0-rc"`; each profile's version is unchanged at `"1.0"`.
