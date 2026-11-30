---
"lushly-botcore": minor
---

### Added

- `gate-outcome-report --by check` aggregates deduplicated failure-to-pass `pair` streaks onto each check row (`failures`, `labels`, `catches`, `coverage.named_tests_share`), adds `findings_passed`, `review` (`review-reported`, `review-missed`, `not-reviewed`, and `unknown` with `coverage.review_unreadable`), `review_by_model`, and `review_rates` when `reviews` is collected, merges pair examples (including `tests_passed_later` and trusted git-tree test-title resolution) newest-first with unpaired failed attempts under an `indent=2` 100k response size budget, and wires scenarios 06 and 10.
