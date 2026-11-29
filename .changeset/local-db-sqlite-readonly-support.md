---
"@lushly-dev/local-db": minor
---

`SqliteAdapter` takes `readOnly: true`, for a tool that reads a SQLite file another program owns and may be writing, such as the Loam desktop's store. A read-only adapter opens the file with `node:sqlite`'s `readOnly`, creates no database and never changes the main file (SQLite may create `-wal` and `-shm` files beside a WAL file it reads, the `-wal` empty). It changes no setting, refuses a file whose `user_version` is not 1, ignores tables beside `records`, and answers every write with `STORAGE_ERROR`. A `batch` of `GET`s alone still runs.

The new `@lushly-dev/local-db/support` entry exports the rules every adapter shares, for an adapter written elsewhere that must match them: `queryRows`, `asRow`, `recordId`, `requireId`, `UPSERT_TABLES`, `parseBatchPath`, `rolledBack`, `assertValidName` and `jsonCopy`, with the `Row` type. It is browser-safe and loads no adapter. Nothing that already exists changes.
