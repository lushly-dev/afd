---
"afd-python": patch
---

### Fixed

- **Python CLI `CONNECTION_ERROR` messages unwrap `ExceptionGroup` wrappers instead of reporting `unhandled errors in a TaskGroup`** ([#5273](https://github.com/lushly-dev/afd/issues/5273)). When a Streamable HTTP connection fails (for example against a closed local port), `afd connect`, `afd status`, `afd validate`, `afd call`, `afd tools`, `afd batch`, and `afd stream` (with `AFD_FORMAT`) now report the redacted underlying cause (for example `Could not connect to http://127.0.0.1:1/mcp: All connection attempts failed` instead of `Could not connect to http://127.0.0.1:1/mcp: unhandled errors in a TaskGroup (1 sub-exception)`), while keeping exit codes, `UNAUTHORIZED` / 401 / 403 auth classification, credential redaction, and validation behavior unchanged. (Legacy `afd stream` without `AFD_FORMAT` keeps its separate `STREAM_FAILED` formatting.)
