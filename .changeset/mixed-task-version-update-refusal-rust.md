---
"afd-rust": patch
---

### Fixed

- **Mixed `tasks` 1.0 / 1.1 shared-store `tasks/update` answers are no longer silently dropped** ([#3949](https://github.com/lushly-dev/afd/issues/3949)). A `tasks` 1.0 server process (`TaskOptions::with_allow_input` off) sharing a `TaskStore` with a `tasks` 1.1 process keeps safe, compatible reads on `tasks/get` and cancels via `tasks/cancel`, and now explicitly refuses valid `tasks/update` answers to unanswered, unexpired questions with JSON-RPC `-32600` (`UNSUPPORTED_OPTION`, `retryable: false`, naming `TaskOptions::with_allow_input`) after input-specific scope checks so the question remains outstanding.
