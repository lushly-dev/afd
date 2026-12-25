---
"afd-spec": patch
---

[`spec/error-codes.md`](https://github.com/lushly-dev/afd/blob/main/spec/error-codes.md) describes `SESSION_REQUIRED` for any command that keeps something for the caller's MCP session and was called without one, a host's own command included, not only `afd-context-enter` and `afd-context-exit`. The code, its profile and its `retryable` value are unchanged ([#5682](https://github.com/lushly-dev/afd/issues/5682)).
