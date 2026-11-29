---
"@lushly-dev/local-db": minor
---

`@lushly-dev/local-db/support` now also exports `isCreateOnly` and `recordExists`, so external adapters (such as Loam desktop's `DesktopStoreAdapter`) share the same `batch()` `createOnly` validation and 409 `CONFLICT` error rules as the built-in adapters (#3190).
