---
"afd-python": minor
---

### Added

- **Scenario expectations for `warnings`, `alternatives`, `sources`, and `error.details`** ([#5257](https://github.com/lushly-dev/afd/issues/5257)). `afd.testing.scenarios` (`Expectation`, `CollectionExpectation`, `parse_scenario`, `find_expectation_problems`, `resolve_expectation_references`, `evaluate_result`, `validate_scenario`) now parses, validates (including `allow_step_references` and rejecting explicit `null`/bare YAML keys), resolves `${{ steps[i]... }}` references in, and evaluates `warnings`, `alternatives`, `sources`, and `error.details` across step expectations, `follow.expect`, and `follow.retry`, at parity with `@lushly-dev/afd-testing`.
