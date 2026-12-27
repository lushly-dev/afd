---
"@lushly-dev/local-db": patch
---

Count each distinct filtered field once in `IndexedDbAdapter.list()` when matching compound indexes, so an index that repeats a field (such as `['kind', 'kind']`) does not skip remaining filters (#6028).
