---
"afd-python": minor
---

### Added

- **Request `_meta`, a token provider, and `stream()` meta and confirmation in the client and CLI** ([#4183](https://github.com/lushly-dev/afd/issues/4183)). `McpClient.call`, `call_tool`, `batch` and `pipe` take `meta`, sent as the request's `_meta` (such as `{"dev.afd/context": "billing"}` or a declared context field); `idempotency_key` wins over a `dev.afd/idempotencyKey` entry in it. `McpClientConfig.token_provider` (and `create_client(token_provider=...)`, and the transports' `token_provider`) returns the bearer token for every HTTP request, sync or async, and is asked again with `refresh=True` once after an HTTP 401, when the request is sent once more; a second 401 is the answer. Concurrent requests refused at once share one refresh. `stream()` takes `meta`, sent as the body's `_meta`, and `confirm`, which acknowledges the command's confirmation with the `Afd-Confirm` header, and sends the provider's token too. The CLI's `afd call` takes `--meta key=value` (repeatable, the value read as JSON when it parses) and `--context <name>`, and `afd stream` takes them and `--confirm`.

### Changed

- **The MCP transports read a `tools/call` result from `structuredContent` when the server sends it**, and from the JSON of its text blocks otherwise, so a server that sends a human-readable text block beside its structured result no longer yields the text in place of the `CommandResult` ([#1752](https://github.com/lushly-dev/afd/issues/1752)).
