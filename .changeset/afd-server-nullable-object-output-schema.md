---
"@lushly-dev/afd-server": patch
---

Stop adding top-level `type: "object"` when `zodToJsonSchema` runs with `{ io: 'output' }` on a schema without a top-level `type` (such as `z.object(...).nullable()`, unions, or `z.any()`), so nullable object output schemas validate `null` as well as valid objects while keeping input schemas typed as `object` (#6029).
