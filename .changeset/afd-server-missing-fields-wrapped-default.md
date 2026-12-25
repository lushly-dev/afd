---
"@lushly-dev/afd-server": patch
---

Leave a field the caller may omit out of a `VALIDATION_ERROR`'s `missingFields` when its default or optional marker is wrapped, as in `default(5).nullable()`, `optional().nullable()`, `default([]).readonly()` and `prefault(5)`. Whether a field counts as required now follows the same rule as `required` in the command's JSON Schema (#5701).
