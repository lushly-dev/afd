---
"@lushly-dev/local-db": minor
---

A `batch()` `POST` can now be create-only: with `createOnly: true` it fails with a 409 (`CONFLICT`) and rolls the batch back when a record with that ID exists, instead of replacing it. `MemoryAdapter`, `IndexedDbAdapter` and `SqliteAdapter` implement it, and `createOnly: true` on any other method is a 400 (`false` is the same as leaving it out). `HttpAdapter` sends the flag in the batch body, so a server behind it must honour it, and `runDataAdapterContract` now checks these rules, so a custom adapter run against it must too. The to-do example uses it to stop two processes from writing one history number (#1317).
