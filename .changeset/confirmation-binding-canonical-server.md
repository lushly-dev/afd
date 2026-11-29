---
"@lushly-dev/afd-server": patch
---

`confirmationBinding` now uses `@lushly-dev/afd-core/internal/canonical-json` instead of its own canonical JSON encoder ([#3170](https://github.com/lushly-dev/afd/issues/3170)), keeping confirmation digests aligned with approvals and the Python, Rust and C++ implementations. Unencodable inputs (such as a JSON number parsed as `Infinity`) now fail closed at the confirmation gate with `VALIDATION_ERROR` (`reason: 'input-not-canonical'`) rather than escaping as a `TypeError`, and up-front `afd-batch`/`afd-pipe` approval call bindings drop their `JSON.stringify` fallback and refuse unbindable requests with `APPROVAL_UNAVAILABLE` (`reason: 'input-not-canonical'`).
