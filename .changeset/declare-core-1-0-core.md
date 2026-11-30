---
"@lushly-dev/afd-core": minor
---

`AFD_CONTRACT_VERSION` is now `'1.0'`, typed as `string` so that a later contract version is no type change: the AFD contract's core is declared 1.0 ([#1926](https://github.com/lushly-dev/afd/issues/1926)). `afd-help` returns it as `contractVersion`, and the server advertises it as `version` in `_meta["dev.afd/contract"]` on `server/discover` and `initialize`. It reads `'1.0'` where it read `'1.0-rc'`; each profile's version is unchanged at `'1.0'`.
