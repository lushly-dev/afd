---
"lushly-botcore": patch
---

### Fixed

- **The gate-discipline Python test-case extractor (`report-test-changes-proof.mjs`) now lexes comments, strings, triple-quoted docstrings and f-strings before scanning for `def test_` (#3866).** Previously it stripped from `#` before looking for the closing `"""` or `'''`, so a one-line docstring containing `#` (such as `"""Finding #1: ..."""`) swallowed subsequent tests until the next triple quote. The seeded `gate-discipline` skill moves to 1.5.1.
