---
"afd-python": patch
---

### Fixed

- **Python CLI shares `ExceptionGroup` unwrapping across legacy `afd stream`, `failure_from_exception`, and `unknown_outcome_batch`** ([#5532](https://github.com/lushly-dev/afd/issues/5532)). Legacy `afd stream` without `AFD_FORMAT` (text and `-f json`), post-connect `failure_from_exception` callers, and `unknown_outcome_batch` now reuse the shared `_exception_detail` helper so `BaseExceptionGroup` / `TaskGroup` wrapper text no longer leaks while keeping URL redaction, `TimeoutError() from CancelledError()`, OAuth/token-store messages, and output shapes unchanged.
