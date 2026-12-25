---
"@lushly-dev/local-db": patch
---

`IndexedDbAdapter.list()` with `sort: 'id'` compares IDs with `localeCompare`, as `MemoryAdapter` and `SqliteAdapter` do, instead of by code unit. It now reads every matching record to sort them, even with a `limit`. An indexed numeric sort with `order: 'desc'` keeps tied records in ascending ID order, as `SqliteAdapter` does; a page reads every record that ties with one of its own (#5724).
