---
"afd-spec": patch
---

Idempotency keys: S3 in `idempotency.md` states when a stdio call is scoped to its connection ([#3062](https://github.com/lushly-dev/afd/issues/3062)): the step decides it after middleware, and a call has no identity of its own when it carries no credentials and its actor is absent, the server's default, or an `agent` with no `id` or `onBehalfOf`. It also states the case of an MCP request on such a lane that saw no connection start (Python's SDK in-process client), which is refused with `UNAUTHORIZED` before confirmation, and that a direct in-process caller binds M8 as usual.
