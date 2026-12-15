---
"afd-python": minor
---

### Added

- **Scenario step `meta`, `expect.metadata`, and step references in `expect` and `follow`** ([#3398](https://github.com/lushly-dev/afd/issues/3398)). `afd.testing.scenarios` now parses, validates and executes `Step.meta` (forwarding a fresh copy per call to handlers declaring `meta` and setting `context.idempotency_key` from `dev.afd/idempotencyKey`, repeating `meta` on unchanged `retry` / `thenRetry` follow-ups while omitting it on recovery `call` and `fix-input` follow-ups, and failing closed before dispatch when `InProcessExecutorConfig(supports_meta=False)`), checks `Expectation.metadata` on both successes and failures, and resolves `${{ steps[i]... }}` references in `meta`, `expect`, `follow.expect` and `follow.retry` (`resolve_expectation_references`, `StepReferenceError`, `ScenarioError`).

### Changed

- **`resolve_step_references` now raises `StepReferenceError`** (a `ValueError` subclass) when a `${{ steps[N].path }}` reference targets a step that has not run or a path that does not exist, matching TypeScript instead of returning `None` or `""`. Callers can catch `StepReferenceError` (or fix unresolved references in their scenarios); inside `InProcessExecutor`, unresolved references now report `StepError.type == "reference_error"`.
