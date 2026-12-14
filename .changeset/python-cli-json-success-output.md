---
"afd-python": minor
---

### Changed

- **`afd connect`, `disconnect`, `status` and `validate` print a `CommandResult` with JSON** ([#5028](https://github.com/lushly-dev/afd/issues/5028), parity with the TypeScript CLI's [#4204](https://github.com/lushly-dev/afd/issues/4204) and [#5029](https://github.com/lushly-dev/afd/issues/5029)). JSON is `AFD_FORMAT=json`, `--json`, or the commands' new `-f/--format json`. `connect` returns `{connected, url, transport, serverInfo}` with its credential and header notices as `warnings` (no longer on stderr); `disconnect` returns `{disconnected, url}`; `validate` and `validate --surface` return their report in `data`, with `mode`, `valid` and `strict`, or fail with `VALIDATION_FAILED` and the report in `error.details`. Every `url` is redacted. The `connect` key `data.server` is now `data.url`, and `validate`'s report keys are camelCase (`toolCount`); a connection failure is reported as a `CommandResult` failure instead of the report's `errors` list.
- **`afd status` connects to the saved server.** It reports `{connected: true, url, transport, serverInfo}` when the server answers and `{connected: false, url, transport, error: {code, message, suggestion, retryable}}`, exit 0, when it does not, in text as well as JSON; it takes `-H`. It used to read only `state.json` and print `{connected, server}`.
