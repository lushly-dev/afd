---
"@lushly-dev/local-db": patch
---

`SqliteAdapter.list()` and an indexed `IndexedDbAdapter.list()` match a filter on a field that holds an array or object by its string form, as `MemoryAdapter` does: `{ tags: 'red' }` finds a record whose `tags` is `['red']`. An index still answers the filter while the field holds no such value; otherwise the query reads the table. `SqliteAdapter` filters through an index only when its own `indexes` option declares it, a `readOnly` one included. `IndexedDbAdapter` also reads the table for a filter whose comma-separated parts include an empty string, `true`, `false`, `null`, `undefined` or `[object Object]`, and when there is no `IDBKeyRange` (#5725).
