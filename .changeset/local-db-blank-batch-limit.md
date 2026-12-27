---
"@lushly-dev/local-db": patch
---

`normalizeBatchOperation()` and local adapters' `batch()` ignore blank or whitespace-only `limit` and `offset` query parameters on legacy batch `GET` list paths instead of coercing them to `0` and returning zero rows, matching other non-integer values (#6221).
