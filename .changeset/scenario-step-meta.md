---
"@lushly-dev/afd-testing": minor
"@lushly-dev/afd-client": minor
"@lushly-dev/afd-cli": minor
---

A scenario step can send `_meta`, so a job can repeat a keyed call (#3198). A step's `meta` holds the `_meta` values for its call, such as `{ dev.afd/idempotencyKey: k1 }`, and step references resolve in it. `afd scenario run` sends it as the request's `_meta`. `InProcessExecutor` passes it to the handler as a fourth argument and sets `context.idempotencyKey` from `dev.afd/idempotencyKey`. A `retry` or `thenRetry` follow-up sends it again. `ScenarioExecutor` refuses a step that has it, because the subprocess CLI cannot send `_meta`. `expect.metadata` checks `result.metadata` the way `data` checks `result.data`, on a success or a failure, so a scenario can assert `metadata.idempotentReplay: true`. `McpClient`'s request options take `meta`, the `_meta` values a `tools/call` sends alongside `idempotencyKey`.
