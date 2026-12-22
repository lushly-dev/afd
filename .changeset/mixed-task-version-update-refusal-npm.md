---
"@lushly-dev/afd-server": patch
---

Fix mixed `tasks` 1.0 / 1.1 shared-store handling (#3949): a `tasks` 1.0 process (`TaskOptions.allowInput` off) continues to provide safe, compatible reads of `tasks` 1.1 records on `tasks/get` (enforcing owner, TTL, command scope, input-specific scope, elicitation capability `-32021`, and non-approver `approvalToken` stripping) and cancels via `tasks/cancel`, while refusing valid `tasks/update` answers to unanswered, unexpired questions with JSON-RPC `-32600` (`UNSUPPORTED_OPTION`, `retryable: false`, naming `TaskOptions.allowInput`) instead of silently acknowledging and dropping the answer. Also align form `tasks/update` validation to require the exact requested field set, matching Python and Rust.
